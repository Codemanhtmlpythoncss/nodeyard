# shellcheck shell=bash
# shellcheck disable=SC2034 # NY_FEATURE is read by the journal.
# ipfollow: a worker whose own address changed tells the cluster by itself.
#
# k3s is installed with the node's address written into its service
# (--node-ip). When the router later gives the machine another one, k3s-agent
# keeps announcing the old address: the server looks for it where it no longer
# is, and the node shows "Status unknown". The reconnect timer ('relink
# --auto') notices, writes the new address into the service and restarts
# k3s-agent; Kubernetes and the dashboard then use the new address.
#
# Only on workers. The server's address is what every worker is set up with,
# so it never changes it; it only says so in the journal.

IPF_CONFIRM=2      # rounds in a row that must see the same new address
IPF_GAP=300        # seconds between two changes at most
IPF_UNITS="/etc/systemd/system/k3s-agent.service /etc/rancher/k3s/config.yaml"

# ipf_pinned FILE -- the --node-ip in a k3s service or config file.
ipf_pinned() {
    local f
    f="$(ny_path "$1")"
    [[ -r "$f" ]] || return 0
    tr '\n' ' ' <"$f" | sed -n "s/.*node-ip[\"' :=\\\\	]\{1,\}\([0-9]\{1,3\}\.[0-9.]*[0-9]\).*/\1/p"
}

# ipf_replace FILE OLD NEW -- the file's text with this machine's address replaced.
ipf_replace() {
    local old="${2//./\\.}" e
    e="s/(^|[^0-9.])${old}([^0-9.]|\$)/\\1$3\\2/g"
    sed -E -e "$e" -e "$e" "$(ny_path "$1")"
}

# ipf_new_address OLD -- this machine's address now, if OLD is gone and there is
# exactly one candidate: the one on the interface the cluster uses.
ipf_new_address() {
    local iface new
    iface="${K3S_IFACE:-}"
    if [[ -z "$iface" ]]; then
        iface="$(tr '\n' ' ' <"$(ny_path /etc/systemd/system/k3s-agent.service)" 2>/dev/null | sed -n "s/.*flannel-iface[\"' =\\\\	]\{1,\}\([A-Za-z0-9_.-]*\).*/\1/p" || true)"
    fi
    [[ -n "$iface" ]] || iface="$(relink_route_dev 1.1.1.1)"
    [[ -n "$iface" && "$iface" != tailscale* ]] || return 0
    new="$(ny_iface_ipv4 "$iface" 2>/dev/null || true)"
    ny_valid_ipv4 "$new" || return 0
    [[ "$new" == "$1" || "$new" == 169.254.* ]] && return 0
    tsfb_valid_ts "$new" && return 0
    printf '%s\n' "$new"
}

# ipf_pass -- one round of the timer.
ipf_pass() {
    [[ "$NY_DRY_RUN" -eq 0 ]] || return 0
    local f old="" new now self seen count last src u text mode
    # Its own undo entry: 'uninstall k3s' must not bring an old service file back.
    local NY_FEATURE=ip-follow
    f="${NY_STATE}/relink/ipfollow"
    now="$(date +%s)"
    self="$(ny_self_name)"
    if [[ "$K3S_ROLE" == server ]]; then
        ipf_server_note "$f" "$now"
        return 0
    fi
    [[ "$K3S_ROLE" == agent ]] || return 0
    for u in $IPF_UNITS; do
        old="$(ipf_pinned "$u")"
        [[ -n "$old" ]] && break
    done
    src="$old"
    last="$(relink_state_get "$f" last)"
    if [[ -n "$old" ]] && tsfb_local_has "$old"; then
        [[ -z "$(relink_state_get "$f" new)" ]] || relink_state_put "$f" "last=${last}"
        return 0
    fi
    tsfb_read_nodes >/dev/null
    # Not written down: what Kubernetes has for this node.
    [[ -n "$old" ]] || old="$(awk -F'|' -v n="$self" 'tolower($1) == tolower(n) {split($3, a, " "); print a[1]; exit}' "$(tsfb_file nodes)" 2>/dev/null || true)"
    ny_valid_ipv4 "$old" || return 0
    if tsfb_local_has "$old"; then
        [[ -z "$(relink_state_get "$f" new)" ]] || relink_state_put "$f" "last=${last}"
        return 0
    fi
    new="$(ipf_new_address "$old")"
    [[ -n "$new" ]] || return 0      # no address at all: the cable is out
    # k3s-agent restarted with it, but the server hasn't heard yet.
    [[ -z "$src" && "$(relink_state_get "$f" told)" == "$new" ]] && return 0
    if awk -F'|' -v n="$self" -v ip="$new" 'tolower($1) != tolower(n) && index(" " $3 " ", " " ip " ") {f = 1} END {exit !f}' "$(tsfb_file nodes)" 2>/dev/null; then
        relink_log "this machine's address changed from ${old} to ${new}, but another node uses ${new}: not changing k3s"
        return 0
    fi
    seen="$(relink_state_get "$f" new)" count="$(relink_state_get "$f" count)"
    [[ "$seen" == "$new" && "$count" =~ ^[0-9]+$ ]] || count=0
    count=$((count + 1))
    if ((count < IPF_CONFIRM || now - ${last:-0} < IPF_GAP)); then
        relink_state_put "$f" "new=${new}" "count=${count}" "last=${last}"
        return 0
    fi
    relink_log "this machine's address changed from ${old} to ${new}: telling k3s and restarting k3s-agent"
    if [[ -n "$src" ]]; then
        for u in $IPF_UNITS; do
            [[ "$(ipf_pinned "$u")" == "$old" ]] || continue
            text="$(ipf_replace "$u" "$old" "$new")"
            [[ -n "$text" ]] || continue
            mode="$(stat -c '%a' -- "$(ny_path "$u")" 2>/dev/null || echo 600)"
            ny_write_file "$u" "0${mode#0}" <<<"$text"
        done
    fi
    [[ -n "$(ny_cfg_get node "$self" node-ip)" ]] && ny_cfg_set node "$self" node-ip "$new"
    ny_service_daemon_reload
    ny_run systemctl restart k3s-agent || relink_log "couldn't restart k3s-agent"
    relink_state_put "$f" "last=${now}" "told=${new}"
    tsfb_nodes_changed
    return 0
}

# ipf_server_note STATE NOW -- a server that lost the address it was installed with.
ipf_server_note() {
    local old last
    old="$(ipf_pinned /etc/systemd/system/k3s.service)"
    old="${old:-$K3S_NODE_IP}"
    ny_valid_ipv4 "$old" || return 0
    tsfb_local_has "$old" && return 0
    last="$(relink_state_get "$1" last)"
    (($2 - ${last:-0} >= 3600)) || return 0
    relink_log "this server no longer has its address ${old}, which every worker connects to: give it back (a fixed address in the router or on this machine)"
    relink_state_put "$1" "last=$2"
    return 0
}
