# shellcheck shell=bash
# shellcheck disable=SC2034 # NY_YES is read by the shared confirmation helpers.
# tailscale-fallback: when another cluster machine doesn't answer at its LAN
# address but does over Tailscale, send the traffic for that LAN address
# through Tailscale until the LAN works again.
#
# Everything in the cluster (k3s-agent to its server, the server to kubelets,
# the pod network between machines, the dashboard to node agents) uses each
# node's LAN address. Without that path a node shows "Status unknown" and no
# model can run on it, even though Tailscale still reaches it. k3s can't
# change a node's address while it runs, so this redirects below it, in the
# kernel, on each machine for the others it can't reach:
#
#   - TCP, and the pod network's VXLAN packets (UDP 8472), sent to the LAN
#     address go to the Tailscale address instead (nat table, own chains);
#   - a smaller TCP segment size for that node's pods, because Tailscale
#     carries smaller packets than a LAN;
#   - the pod network's checksums made by the kernel instead of being left to
#     the network card (tsfb_checksums): a redirected VXLAN packet otherwise
#     arrives with a wrong checksum, and the other machine drops it.
#
# Never other UDP: tailscaled itself sends its packets to LAN addresses, and
# redirecting those would send Tailscale through Tailscale. Ping isn't
# redirected either, so it always shows the real LAN, and neither are TCP
# connections from source ports 28100-28299: that is how this (and the
# dashboard) still tests the LAN itself.
#
# A machine is only used over Tailscale after it proves who it is: its TLS
# certificate must be signed by this cluster's CA and be for that node. So
# another machine that happens to have the address is never mistaken for it.
#
# nodeyard-relink.timer runs this every 20 s ('relink --auto'), before the
# rest of relink. The LAN is always preferred.

ny_cmd "tailscale-fallback" tsfb_cmd "Nodes" "Reach cluster machines over Tailscale while their LAN address doesn't answer (on, off, status)" tailscale-fallback json

ny_cfg_schema_add network.tailscale-fallback bool "" "Reach other nodes over Tailscale while their LAN address doesn't answer (default true)"

TSFB_CHAIN="NODEYARD-TSFB"
TSFB_SNAT="NODEYARD-TSFB-SNAT"
TSFB_MSS="NODEYARD-TSFB-MSS"
TSFB_IFACE="tailscale0"
TSFB_VXLAN="flannel.1"      # the pod network's own interface
TSFB_OFFLOAD="tx-checksum-ip-generic"
TSFB_PORTS="28100-28299"    # source ports that are never redirected
TSFB_REFRESH=45             # seconds between reads of the node list
TSFB_GOOD=3                 # LAN checks in a row that must pass to go back to it

# The other machines, one per index.
declare -ga TP_NAME=() TP_ROLE=() TP_IP=() TP_PUB=() TP_TS=() TP_CIDR=() TP_STATE=() TP_GOOD=() TP_SINCE=()
TSFB_SELF="" TSFB_SELF_TS="" TSFB_SELF_PATH="" TSFB_FRESH=0

tsfb_cmd_help() {
    cat <<'HELP'
Usage: nodeyard tailscale-fallback [status|on|off] [--json]

When another machine of the cluster doesn't answer at its LAN address but does
over Tailscale, its cluster traffic (Kubernetes, the pod network, the node
agent) goes through Tailscale until the LAN answers again. This is on by
default on machines with Tailscale and the reconnect timer ('nodeyard
relink-watch install'); the timer checks every 20 s.

Each machine decides for itself, so it has to be set up on both: the server
and the worker that can be away from the LAN.

  status   which machines are reached over the LAN and which over Tailscale
  on       use it (the default)
  off      never use it, and remove its redirects now

A machine must prove it is the right one (a certificate from this cluster)
before Tailscale is used for it. Switches are logged:
journalctl -t nodeyard-relink
HELP
}

tsfb_file() { printf '%s\n' "${NY_STATE}/relink/tsfb${1:+-$1}"; }

tsfb_enabled() { [[ "$(ny_cfg_get network "" tailscale-fallback)" != false ]]; }

tsfb_valid_ts() {
    [[ "${1:-}" == 100.* ]] && ny_valid_ipv4 "$1" || return 1
    local b="${1#100.}"
    b="${b%%.*}"
    ((10#$b >= 64 && 10#$b <= 127))
}

# tsfb_local_has ADDRESS -- is it one of this machine's own addresses?
tsfb_local_has() {
    ip -4 -o addr show scope global 2>/dev/null | awk -v a="$1" '{for (i = 1; i < NF; i++) if ($i == "inet") {split($(i + 1), p, "/"); if (p[1] == a) f = 1}} END {exit !f}'
}

# tsfb_tool NAME -- the system's program, or the copy k3s brings along.
tsfb_tool() {
    if have "$1"; then
        printf '%s\n' "$1"
        return 0
    fi
    local d
    for d in /var/lib/rancher/k3s/data/current/bin/aux /var/lib/rancher/k3s/data/current/bin; do
        d="$(ny_path "${d}/$1")"
        [[ -x "$d" ]] && { printf '%s\n' "$d"; return 0; }
    done
    ny_simulating && printf '%s\n' "$1"
}

# tsfb_ca -- the certificate authority of this cluster's machines.
tsfb_ca() {
    local f
    for f in /var/lib/rancher/k3s/agent/server-ca.crt /var/lib/rancher/k3s/server/tls/server-ca.crt; do
        f="$(ny_path "$f")"
        [[ -r "$f" ]] && { printf '%s\n' "$f"; return 0; }
    done
    ny_simulating && printf '%s\n' /var/lib/rancher/k3s/agent/server-ca.crt
}

# --- the other machines ------------------------------------------------------

# tsfb_kubectl ARGS... -- kubectl as a server's admin, or as a worker's k3s,
# which may list every node. With TSFB_AS=kubelet: as a worker's kubelet, which
# may only see and change its own node.
tsfb_kubectl() {
    if [[ "$K3S_ROLE" == agent ]]; then
        local kc
        kc="$(ny_path "/var/lib/rancher/k3s/agent/${TSFB_AS:-k3scontroller}.kubeconfig")"
        [[ -r "$kc" ]] || ny_simulating || return 1
        KUBECONFIG="$kc" "$(ny_path "$NY_K3S_BIN")" kubectl --request-timeout=8s "$@"
    else
        kctl_available || return 1
        kctl --request-timeout=8s "$@"
    fi
}

# tsfb_read_nodes -- the node list, from Kubernetes at most every TSFB_REFRESH
# seconds and else from the last answer (which is all there is while the
# server can't be reached).
tsfb_read_nodes() {
    local f now at out
    f="$(tsfb_file nodes)"
    now="$(date +%s)"
    at="$(sed -n '1s/^#//p' "$f" 2>/dev/null || true)"
    TSFB_FRESH=0
    if [[ "$at" =~ ^[0-9]+$ ]] && ((now - at < TSFB_REFRESH && now >= at)); then
        sed 1d "$f"
        return 0
    fi
    out="$(tsfb_kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.metadata.labels.node-role\.kubernetes\.io/control-plane}{"|"}{.status.addresses[?(@.type=="InternalIP")].address}{"|"}{.metadata.annotations.flannel\.alpha\.coreos\.com/public-ip}{"|"}{.metadata.annotations.nodeyard/tailscale-ip}{"|"}{.metadata.annotations.nodeyard/server-path}{"|"}{.spec.podCIDR}{"\n"}{end}' 2>/dev/null || true)"
    if [[ "$out" == *"|"* ]]; then
        TSFB_FRESH=1
        if [[ "$NY_DRY_RUN" -ne 1 ]] && mkdir -p -- "$(dirname -- "$f")" 2>/dev/null; then
            { printf '#%s\n%s\n' "$now" "$out" >"${f}.new" && mv -f -- "${f}.new" "$f"; } 2>/dev/null || true
        fi
        printf '%s\n' "$out"
        return 0
    fi
    [[ -r "$f" ]] && sed 1d "$f"
    return 0
}

# tsfb_nodes_changed -- ask Kubernetes again next time (the old answer stays,
# for when the server can't be reached then).
tsfb_nodes_changed() {
    local f
    f="$(tsfb_file nodes)"
    [[ -r "$f" ]] || return 0
    { { echo '#0'; sed 1d "$f"; } >"${f}.new" && mv -f -- "${f}.new" "$f"; } 2>/dev/null || true
}

# tsfb_add_peer NAME ROLE IP PUBLIC-IP TAILSCALE-IP POD-CIDR
tsfb_add_peer() {
    local i="${#TP_NAME[@]}" old
    ny_valid_ipv4 "$3" || return 0
    tsfb_valid_ts "$3" && return 0    # Kubernetes already uses its Tailscale address
    TP_NAME[i]="$1" TP_ROLE[i]="$2" TP_IP[i]="$3" TP_PUB[i]="" TP_TS[i]="" TP_CIDR[i]=""
    if [[ "$4" != "$3" ]] && ny_valid_ipv4 "$4" && ! tsfb_valid_ts "$4"; then TP_PUB[i]="$4"; fi
    if tsfb_valid_ts "$5"; then TP_TS[i]="$5"; fi
    if [[ "$6" =~ ^[0-9.]+/[0-9]+$ ]]; then TP_CIDR[i]="$6"; fi
    # What the last round decided about it.
    old="$(awk -F'|' -v ip="$3" '$2 == ip {print; exit}' "$(tsfb_file)" 2>/dev/null || true)"
    TP_STATE[i]="" TP_GOOD[i]=0 TP_SINCE[i]=""
    if [[ -n "$old" ]]; then
        local ts state good since
        IFS='|' read -r _ _ ts state good since _ <<<"$old"
        [[ "$good" =~ ^[0-9]+$ ]] || good=0
        TP_STATE[i]="$state" TP_GOOD[i]="$good" TP_SINCE[i]="$since"
        if tsfb_valid_ts "$ts" && [[ -z "${TP_TS[i]}" || "${TP_STATE[i]}" == tailscale ]]; then TP_TS[i]="$ts"; fi
    fi
    return 0
}

# tsfb_load_peers -- every other machine; also this one's published values.
tsfb_load_peers() {
    local name cp ips pub ts path cidr ip host list
    TP_NAME=() TP_ROLE=() TP_IP=() TP_PUB=() TP_TS=() TP_CIDR=() TP_STATE=() TP_GOOD=() TP_SINCE=()
    TSFB_SELF="" TSFB_SELF_TS="" TSFB_SELF_PATH=""
    list="$(ny_mktemp)"
    tsfb_read_nodes >"$list"
    while IFS='|' read -r name cp ips pub ts path cidr; do
        [[ -n "$name" ]] || continue
        ip=""
        for ip in $ips; do
            [[ "$ip" == *.* ]] && break
        done
        if relink_is_self "$name" || { [[ -n "$ip" ]] && tsfb_local_has "$ip"; }; then
            TSFB_SELF="$name" TSFB_SELF_TS="$ts" TSFB_SELF_PATH="$path"
            continue
        fi
        tsfb_add_peer "$name" "$([[ "$cp" == true ]] && echo server || echo agent)" "$ip" "$pub" "$ts" "$cidr"
    done <"$list"
    rm -f -- "$list"
    # A worker that never reached its server yet only knows this much.
    if [[ "$K3S_ROLE" == agent && -n "$K3S_SERVER_URL" ]]; then
        host="${K3S_SERVER_URL#*://}"
        host="${host%%/*}"
        host="${host%:*}"
        ny_valid_ipv4 "$host" || host="$(getent ahostsv4 "$host" 2>/dev/null | awk 'NR==1{print $1}' || true)"
        for ip in "${TP_IP[@]+"${TP_IP[@]}"}"; do
            [[ "$ip" == "$host" ]] && return 0
        done
        [[ -n "$host" ]] && ! tsfb_local_has "$host" && tsfb_add_peer server server "$host" "" "" ""
    fi
    return 0
}

# --- can it be reached? ------------------------------------------------------

# tsfb_check INDEX ADDRESS [LAN] -- connect to ADDRESS and check that the machine
# there is this node. Prints ok, wrong (another machine answers) or dead.
tsfb_check() {
    local i="$1" dial="$2" ca rc=0 name port path
    ca="$(tsfb_ca)" || { echo dead; return 0; }
    if [[ "${TP_ROLE[i]}" == server ]]; then
        name="${TP_IP[i]}" port=6443 path=ping
    else
        name="${TP_NAME[i]}" port=10250 path=healthz
    fi
    local -a args=(-sS -o /dev/null --noproxy '*' --cacert "$ca" --connect-timeout 3 --max-time 5)
    [[ -n "${3:-}" ]] && args+=(--local-port "$TSFB_PORTS")
    curl "${args[@]}" --connect-to "${name}:${port}:${dial}:${port}" "https://${name}:${port}/${path}" >/dev/null 2>&1 || rc=$?
    case "$rc" in
        0) echo ok ;;
        51 | 60) echo wrong ;;
        *) echo dead ;;
    esac
}

# tsfb_candidates INDEX -- Tailscale addresses that may be this machine: the one
# it published (or that worked before), the ones with its name, and for a
# server any machine that is online (its certificate decides).
tsfb_candidates() {
    local i="$1"
    {
        [[ -n "${TP_TS[i]}" ]] && printf '%s\n' "${TP_TS[i]}"
        if have tailscale; then
            tailscale status 2>/dev/null | awk -v n="${TP_NAME[i],,}" -v any="$([[ "${TP_ROLE[i]}" == server ]] && echo 1 || echo 0)" '
                $1 !~ /^100\./ || / offline/ {next}
                {h = tolower($2); sub(/\..*/, "", h); b = h; sub(/-[0-9]+$/, "", b)}
                h == n || b == n {print $1; next}
                any {rest[++c] = $1}
                END {for (k = 1; k <= c && k <= 8; k++) print rest[k]}'
        fi
    } | awk '!seen[$0]++'
    return 0
}

# tsfb_eval INDEX -- the path that works now: "lan", "tailscale ADDRESS" or "none".
tsfb_eval() {
    local i="$1" lan cand
    lan="$(tsfb_check "$i" "${TP_IP[i]}" lan)"
    if [[ "$lan" != ok && "${TP_STATE[i]}" == lan ]]; then
        # It worked until now: one lost connection isn't a dead cable.
        ny_simulating || sleep 1
        lan="$(tsfb_check "$i" "${TP_IP[i]}" lan)"
    fi
    if [[ "$lan" == ok ]]; then
        echo lan
        return 0
    fi
    for cand in $(tsfb_candidates "$i"); do
        tsfb_valid_ts "$cand" || continue
        tsfb_local_has "$cand" && continue
        if [[ "$(tsfb_check "$i" "$cand")" == ok ]]; then
            # Kubernetes may have been restarting there a moment ago.
            if [[ "${TP_STATE[i]}" != tailscale && "$(tsfb_check "$i" "${TP_IP[i]}" lan)" == ok ]]; then
                echo lan
            else
                echo "tailscale ${cand}"
            fi
            return 0
        fi
    done
    # On the LAN, but Kubernetes isn't running there (or its port is closed).
    if [[ "$lan" == dead ]] && ping -c 1 -W 1 "${TP_IP[i]}" >/dev/null 2>&1; then
        echo lan
        return 0
    fi
    echo none
}

# --- the redirects -----------------------------------------------------------

# tsfb_nat_rules -- the nat rules for every machine now on Tailscale.
tsfb_nat_rules() {
    local i a svc
    printf '*nat\n:%s - [0:0]\n:%s - [0:0]\n' "$TSFB_CHAIN" "$TSFB_SNAT"
    # tailscaled marks its own packets; never touch those.
    printf -- '-A %s -m mark --mark 0x80000/0xff0000 -j RETURN\n' "$TSFB_CHAIN"
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_STATE[i]}" == tailscale ]] || continue
        for a in "${TP_IP[i]}" ${TP_PUB[i]}; do
            printf -- '-A %s -d %s/32 -p tcp -m tcp ! --sport %s -j DNAT --to-destination %s\n' "$TSFB_CHAIN" "$a" "${TSFB_PORTS/-/:}" "${TP_TS[i]}"
            printf -- '-A %s -d %s/32 -p udp -m udp --dport 8472 -j DNAT --to-destination %s\n' "$TSFB_CHAIN" "$a" "${TP_TS[i]}"
        done
        printf -- '-A %s -d %s/32 -o %s -m conntrack --ctstate DNAT -j MASQUERADE\n' "$TSFB_SNAT" "${TP_TS[i]}" "$TSFB_IFACE"
    done
    # Pods call Kubernetes at a service address that kube-proxy turns into the
    # server's LAN address, too late for the rules above.
    svc="$(tsfb_api_service)"
    if [[ -n "$svc" ]]; then
        printf -- '-A %s -d %s/32 -p tcp -m tcp --dport 443 -j DNAT --to-destination %s:6443\n' "$TSFB_CHAIN" "${svc% *}" "${svc#* }"
    fi
    printf 'COMMIT\n'
}

# tsfb_api_service -- "SERVICE-ADDRESS TAILSCALE-ADDRESS" when every server is
# reached over Tailscale; nothing otherwise.
tsfb_api_service() {
    local i ts="" ipt ip
    [[ "$K3S_ROLE" == agent ]] || return 0
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_ROLE[i]}" == server ]] || continue
        [[ "${TP_STATE[i]}" == tailscale ]] || return 0
        ts="${ts:-${TP_TS[i]}}"
    done
    [[ -n "$ts" ]] || return 0
    ipt="$(tsfb_tool iptables)" || return 0
    ip="$("$ipt" -w 5 -t nat -S KUBE-SERVICES 2>/dev/null | sed -n 's|^-A KUBE-SERVICES -d \([0-9.]*\)/32 .*default/kubernetes:https.*|\1|p' | head -n1 || true)"
    ny_valid_ipv4 "$ip" && printf '%s %s\n' "$ip" "$ts"
    return 0
}

# tsfb_mss_rules -- smaller TCP segments to and from those machines' pods: the
# pod network's 50 extra bytes must fit in Tailscale's packets too, or big
# transfers stall.
tsfb_mss_rules() {
    local i d mtu mss
    mtu="$(cat "$(ny_path "/sys/class/net/${TSFB_IFACE}/mtu")" 2>/dev/null || true)"
    [[ "$mtu" =~ ^[0-9]+$ ]] && ((mtu >= 576)) || mtu=1280
    mss=$((mtu - 90))
    printf '*mangle\n:%s - [0:0]\n' "$TSFB_MSS"
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_STATE[i]}" == tailscale && -n "${TP_CIDR[i]}" ]] || continue
        for d in -d -s; do
            printf -- '-A %s %s %s -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss %s\n' "$TSFB_MSS" "$d" "${TP_CIDR[i]}" "$mss"
        done
    done
    printf 'COMMIT\n'
}

# tsfb_restore RULES -- replace our chains with these rules, all at once.
tsfb_restore() {
    local tool
    tool="$(tsfb_tool iptables-restore)" || return 1
    if ny_simulating; then
        ny_plan_add firewall "Load these redirects: $(grep -- '^-A' <<<"$1" | paste -sd';' - || true)"
        return 0
    fi
    "$tool" -w 5 --noflush <<<"$1" 2>/dev/null
}

# tsfb_jump TABLE CHAIN TARGET -- make CHAIN go through TARGET first of all.
tsfb_jump() {
    local ipt
    ipt="$(tsfb_tool iptables)" || return 1
    [[ "$("$ipt" -w 5 -t "$1" -S "$2" 2>/dev/null | sed -n 2p)" == "-A $2 -j $3" ]] && return 0
    tsfb_unjump "$1" "$2" "$3"
    ny_run "$ipt" -w 5 -t "$1" -I "$2" 1 -j "$3"
}

tsfb_unjump() {
    local ipt
    ipt="$(tsfb_tool iptables)" || return 0
    ny_simulating && return 0
    while "$ipt" -w 5 -t "$1" -D "$2" -j "$3" 2>/dev/null; do :; done
    return 0
}

# tsfb_checksums off|on -- while the pod network's packets are redirected, its
# checksums must be complete before they are sent ("off"); "on" gives the
# interface its own setting back, if it was changed here.
#
# TCP between pods leaves flannel.1 with the checksum still to be filled in
# (tx-checksum-ip-generic). Redirecting the VXLAN packet around it then gives
# that packet a wrong checksum of its own, and the receiving kernel drops it
# (UdpInCsumErrors in 'nstat -az'). Ping has nothing to fill in and gets
# through, so the machine looks fine while no connection to its pods opens:
# the model on it only ever "timed out".
#
# k3s makes flannel.1 anew when it starts, with the setting on, so this is
# looked at on every pass.
tsfb_checksums() {
    local tool f now
    f="$(tsfb_file checksums)"
    [[ "$1" == off || -e "$f" ]] || return 0
    if ! tool="$(tsfb_tool ethtool)"; then
        [[ "$1" == on ]] || relink_log "ethtool is missing, so connections to pods on machines reached over Tailscale may time out"
        return 0
    fi
    now="$("$tool" -k "$TSFB_VXLAN" 2>/dev/null | awk -v k="${TSFB_OFFLOAD}:" '$1 == k { print $2; exit }' || true)"
    if [[ "$1" == off && "$now" == on ]]; then
        if ! ny_run "$tool" -K "$TSFB_VXLAN" "$TSFB_OFFLOAD" off >/dev/null; then
            relink_log "couldn't switch off ${TSFB_OFFLOAD} on ${TSFB_VXLAN}, so connections to pods on machines reached over Tailscale may time out"
            return 0
        fi
        relink_log "the kernel now makes the pod network's checksums (${TSFB_VXLAN}), so they stay right over Tailscale"
        [[ "$NY_DRY_RUN" -eq 1 ]] || { mkdir -p -- "$(dirname -- "$f")" && printf '%s\n' "$TSFB_VXLAN" >"$f"; } 2>/dev/null || true
    elif [[ "$1" == on ]]; then
        [[ "$now" != off ]] || ny_run "$tool" -K "$TSFB_VXLAN" "$TSFB_OFFLOAD" on >/dev/null || true
        [[ "$NY_DRY_RUN" -eq 1 ]] || rm -f -- "$f"
    fi
    return 0
}

tsfb_apply() {
    local i any=0
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_STATE[i]}" == tailscale ]] && any=1
    done
    if ((!any)); then
        tsfb_clear
        return 0
    fi
    tsfb_checksums off
    tsfb_restore "$(tsfb_nat_rules)" || return 1
    tsfb_jump nat OUTPUT "$TSFB_CHAIN" || return 1
    tsfb_jump nat PREROUTING "$TSFB_CHAIN" || return 1
    tsfb_jump nat POSTROUTING "$TSFB_SNAT" || return 1
    if tsfb_restore "$(tsfb_mss_rules)"; then
        tsfb_jump mangle POSTROUTING "$TSFB_MSS" || true
    fi
    return 0
}

# tsfb_clear -- remove every redirect (nothing happens if there are none).
tsfb_clear() {
    local ipt t c
    tsfb_checksums on
    ipt="$(tsfb_tool iptables)" || return 0
    ny_simulating && return 0
    if "$ipt" -w 5 -t nat -S "$TSFB_CHAIN" >/dev/null 2>&1; then
        tsfb_unjump nat OUTPUT "$TSFB_CHAIN"
        tsfb_unjump nat PREROUTING "$TSFB_CHAIN"
        tsfb_unjump nat POSTROUTING "$TSFB_SNAT"
        tsfb_unjump mangle POSTROUTING "$TSFB_MSS"
        for c in "nat ${TSFB_CHAIN}" "nat ${TSFB_SNAT}" "mangle ${TSFB_MSS}"; do
            t="${c%% *}" c="${c#* }"
            "$ipt" -w 5 -t "$t" -F "$c" 2>/dev/null || true
            "$ipt" -w 5 -t "$t" -X "$c" 2>/dev/null || true
        done
    fi
    return 0
}

# tsfb_drop_flows INDEX -- connections made on the old path would stay on it.
tsfb_drop_flows() {
    local ct a
    ct="$(tsfb_tool conntrack)" || return 0
    for a in "${TP_IP[$1]}" ${TP_PUB[$1]}; do
        ny_run "$ct" -D -d "$a" >/dev/null 2>&1 || true
    done
    return 0
}

# --- one round ---------------------------------------------------------------

# tsfb_turn_off -- no redirects and no memory of any.
tsfb_turn_off() {
    local f
    f="$(tsfb_file)"
    [[ -e "$f" ]] || return 0
    tsfb_load_peers
    tsfb_clear
    local i
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_STATE[i]}" == tailscale ]] && tsfb_drop_flows "$i"
        TP_STATE[i]=lan
    done
    [[ "$NY_DRY_RUN" -eq 1 ]] || rm -f -- "$f"
    return 0
}

# tsfb_pass -- check every other machine and switch paths where needed.
tsfb_pass() {
    local self_ts i now out dir verdict was changed=0 server_path=lan
    local -a moved=()
    TP_NAME=()
    self_ts="$(ny_iface_ipv4 "$TSFB_IFACE" 2>/dev/null || true)"
    if ! tsfb_enabled || ! tsfb_valid_ts "$self_ts" || ! have curl || ! tsfb_tool iptables >/dev/null || ! tsfb_ca >/dev/null; then
        tsfb_turn_off
        return 0
    fi
    tsfb_load_peers
    if [[ "${#TP_NAME[@]}" -eq 0 ]]; then
        # The last other machine was removed: its redirects must go too.
        [[ -z "$TSFB_SELF" ]] || tsfb_turn_off
        return 0
    fi
    now="$(date +%s)"
    dir="$(ny_mktemp -d)"
    for i in "${!TP_NAME[@]}"; do
        (tsfb_eval "$i" >"${dir}/${i}") 8>&- &
    done
    wait
    for i in "${!TP_NAME[@]}"; do
        verdict="$(cat "${dir}/${i}" 2>/dev/null || true)"
        was="${TP_STATE[i]}"
        case "$verdict" in
            lan)
                if [[ "$was" == tailscale ]]; then
                    TP_GOOD[i]=$((TP_GOOD[i] + 1))
                    ((TP_GOOD[i] >= TSFB_GOOD)) || continue
                    relink_log "${TP_NAME[i]} answers at ${TP_IP[i]} on the LAN again: Tailscale is no longer used for it"
                    moved+=("$i")
                fi
                TP_STATE[i]=lan
                ;;
            tailscale*)
                out="${verdict#* }"
                if [[ "$was" != tailscale || "${TP_TS[i]}" != "$out" ]]; then
                    relink_log "${TP_NAME[i]} doesn't answer at ${TP_IP[i]} on the LAN: using Tailscale (${out}) for it"
                    moved+=("$i")
                fi
                TP_STATE[i]=tailscale TP_TS[i]="$out" TP_GOOD[i]=0
                ;;
            *)
                # Neither works: leave things as they are.
                TP_GOOD[i]=0
                [[ "$was" == tailscale ]] || TP_STATE[i]=none
                ;;
        esac
        [[ "${TP_STATE[i]}" == "$was" ]] || TP_SINCE[i]="$now"
    done
    rm -rf -- "$dir"
    if ! tsfb_apply; then
        relink_log "couldn't set the Tailscale redirects (iptables failed)"
        tsfb_clear
        return 0
    fi
    for i in "${moved[@]+"${moved[@]}"}"; do
        changed=1
        tsfb_drop_flows "$i"
    done
    for i in "${!TP_NAME[@]}"; do
        [[ "${TP_ROLE[i]}" == server && "${TP_STATE[i]}" == tailscale ]] && server_path=tailscale
    done
    tsfb_save "$self_ts"
    tsfb_publish "$self_ts" "$server_path" "$changed"
    return 0
}

tsfb_save() {
    [[ "$NY_DRY_RUN" -eq 1 ]] && return 0
    local f i
    f="$(tsfb_file)"
    mkdir -p -- "$(dirname -- "$f")" 2>/dev/null || return 0
    {
        for i in "${!TP_NAME[@]}"; do
            printf '%s|%s|%s|%s|%s|%s|%s\n' "${TP_NAME[i]}" "${TP_IP[i]}" "${TP_TS[i]}" "${TP_STATE[i]}" "${TP_GOOD[i]}" "${TP_SINCE[i]}" "${TP_ROLE[i]}"
        done
    } >"${f}.new" 2>/dev/null && mv -f -- "${f}.new" "$f"
    return 0
}

# tsfb_publish TAILSCALE-IP PATH CHANGED -- tell the cluster this machine's
# Tailscale address and how it reaches the server (the dashboard shows both,
# and the other machines use them).
tsfb_publish() {
    ((TSFB_FRESH || $3)) || return 0
    [[ -n "$TSFB_SELF" ]] || return 0
    [[ "$TSFB_SELF_TS" == "$1" && "$TSFB_SELF_PATH" == "$2" ]] && return 0
    local patch
    patch="{\"metadata\":{\"annotations\":{\"nodeyard/tailscale-ip\":\"$1\",\"nodeyard/server-path\":\"$2\"}}}"
    if ny_simulating; then
        ny_plan_add publish "Publish on node ${TSFB_SELF}: Tailscale address $1, server reached over $2"
        return 0
    fi
    if TSFB_AS=kubelet tsfb_kubectl patch node "$TSFB_SELF" --type=merge -p "$patch" >/dev/null 2>&1; then
        tsfb_nodes_changed
    fi
    return 0
}

# tsfb_active_for [ADDRESS] -- is this LAN address (without one: a server)
# reached over Tailscale now?
tsfb_active_for() {
    awk -F'|' -v ip="${1:-}" '$4 == "tailscale" && (ip == "" ? $7 == "server" : $2 == ip) {f = 1} END {exit !f}' "$(tsfb_file)" 2>/dev/null
}

# --- the command ---------------------------------------------------------------

tsfb_cmd() {
    local want=status
    while [[ $# -gt 0 ]]; do
        case "$1" in
            status | on | off) want="$1"; shift ;;
            --yes | -y) NY_YES=1; shift ;;
            *) ny_usage_error "Unknown argument for 'tailscale-fallback': $1" ;;
        esac
    done
    ny_need_root
    k3s_load_state
    [[ "$K3S_ROLE" == agent || "$K3S_ROLE" == server ]] || ny_die "This machine isn't part of a k3s cluster." "" "$NY_E_PRECONDITION"
    if [[ "$want" == off ]]; then
        ny_cfg_set network "" tailscale-fallback false
        relink_lock 30 || true
        tsfb_turn_off
        ny_ok "Cluster traffic only uses the LAN now, also when it doesn't work."
    elif [[ "$want" == on ]]; then
        ny_cfg_set network "" tailscale-fallback true
        relink_lock 30 || true
        tsfb_pass
        ny_ok "Machines that don't answer on the LAN are reached over Tailscale."
        relink_watch_installed || ny_warn "The check isn't running on this machine yet: sudo nodeyard relink-watch install"
    fi
    tsfb_status
}

tsfb_status() {
    local f enabled=1 watch=0 self_ts name ip ts state role since
    local -a rows=()
    f="$(tsfb_file)"
    tsfb_enabled || enabled=0
    relink_watch_installed && watch=1
    self_ts="$(ny_iface_ipv4 "$TSFB_IFACE" 2>/dev/null || true)"
    if [[ -r "$f" ]]; then
        while IFS='|' read -r name ip ts state _ since role; do
            [[ -n "$name" ]] || continue
            rows+=("$(ny_json_obj "name=$name" "role?=$role" "address=$ip" "tailscale_ip?=$ts" "path=${state:-none}" "since?=$since")")
            case "$state" in
                lan) ny_info "  ${name}: on the LAN (${ip})" ;;
                tailscale) ny_info "  ${name}: over Tailscale (${ts}); ${ip} doesn't answer" ;;
                *) ny_info "  ${name}: doesn't answer, neither at ${ip} nor over Tailscale" ;;
            esac
        done <"$f"
    fi
    if [[ "$NY_JSON" -eq 1 ]]; then
        ny_json_out "$(ny_json_obj ok:=true "enabled:=$(ny_json_bool "$enabled")" "timer:=$(ny_json_bool "$watch")" "tailscale_ip?=$self_ts" "nodes:=$(ny_json_arr "${rows[@]+"${rows[@]}"}")" "plan:=$(ny_plan_json)")"
        return 0
    fi
    if ((!enabled)); then
        ny_info "Tailscale fallback is off. Turn it on: sudo nodeyard tailscale-fallback on"
    elif [[ -z "$self_ts" ]]; then
        ny_warn "This machine has no Tailscale address, so it can't use Tailscale as a fallback."
    elif ((!watch)); then
        ny_warn "The check isn't running on this machine: sudo nodeyard relink-watch install"
    elif [[ "${#rows[@]}" -eq 0 ]]; then
        ny_info "No other machine was checked yet (the first check runs within a minute)."
    fi
    return 0
}
