# The web dashboard

A web page about your cluster, updating in real time: how big it is, how busy
it is, what is using the memory, where everything is, and a place to chat with
the AI models you run. It needs a password, loads nothing from the internet,
and works in dark and light themes, on a phone too.

## Opening it

On the server (the machine that runs the k3s control plane):

```bash
sudo nodeyard dashboard start      # a service that keeps running and starts at boot
```

or choose **Web dashboard** in the main menu (`sudo nodeyard`). Then browse to
the address it prints: **`http://<the server's Tailscale address>:9092`**, the
same way you'd open Nextcloud. It asks for the dashboard password on a sign-in
page.

- `start` makes a random password the first time and shows it once. Show it
  again with `sudo nodeyard dashboard password --show`, choose your own with
  `sudo nodeyard dashboard password` (it asks twice, hidden), or make a new
  random one with `--random`. Changing it signs everyone out. After 5 wrong
  tries an address is locked out for 5 minutes.
- By default it listens on this machine and on the Tailscale address (Tailscale
  already encrypts the traffic), and opens that port in ufw/firewalld for the
  Tailscale interface only. No Tailscale? It listens on this machine only: use
  an SSH tunnel, `ssh -L 9092:localhost:9092 you@your-server`, and browse to
  <http://localhost:9092>.
- `--listen` changes who can reach it: `local` (this machine only),
  `tailscale`, `all` (every interface, plain HTTP, avoid on shared networks) or
  addresses like `--listen local,192.168.1.10`.

| Command | |
|---|---|
| `dashboard start [--port N] [--listen WHERE] [--interval S]` | Install and start the service (port 9092; reads the cluster every 2 s) |
| `dashboard stop` | Stop it and remove the service |
| `dashboard status [--json]` | Running? On which addresses? |
| `dashboard password [--show\|--random\|--stdin]` | Set, show or randomise the sign-in password |
| `dashboard run [--port N]` | Run it in this terminal instead (Ctrl-C stops it) |
| `dashboard agent install\|remove\|status` | The per-node agents (below) |
| `--demo dashboard run` | A simulated four-node cluster, to look around first |
| `sudo nodeyard reboot-cluster [--timeout SECONDS]` | Drain and reboot each worker, verify it returns, then reboot the control server last |

It needs `python3` (3.8 or newer; nodeyard offers to install it).

## What's on it

- **Real time.** The server reads the cluster every 2 seconds and pushes each
  reading to the page the moment it has it; the page changes in place (bars
  and charts glide to their new values, nothing flashes or jumps). The top bar
  says "Live · real time"; if the stream drops, the page quietly polls instead.
- **Overview**: cluster health; nodes, pods, **total CPU, memory and disk with
  how much is used**, network throughput; CPU, memory, network and pod charts
  for the last 5 minutes to an hour with a hover tooltip per node; a card per
  node with its **IP address**, load, temperature and clock speed; the busiest
  pods; things that need attention; usage by namespace; recent events.
- **Nodes**: every machine with status, roles, IP address, CPU, memory, disk,
  clock speed, temperature, load, network, OS and age, sortable. Click one for
  its history charts (CPU, memory, clock), **temperatures for every sensor**
  (CPU, GPU, disks, board, Wi-Fi, battery) over 15 minutes to 24 hours with
  each one's lowest and highest, memory breakdown, addresses, conditions,
  taints, labels, its biggest programs and its pods.
- **Devices sidebar**: keep each node's temperature, load, CPU and memory in
  view while using other pages. Expand a node for sensor readings and short
  history charts, or open its full details. Short Ready/NotReady heartbeat
  flaps show as **Checking in** or **Recovering** for up to a minute; sustained
  outages remain critical. Press `d` or use the Devices button.
- **Processes**: what is running on each machine and **what is using the
  memory**: a bar of the biggest consumers (named by pod or service), a card per
  machine with CPU model, per-core **clock speeds**, **temperature**, load,
  uptime, memory pressure, OOM kills, low-voltage warnings, and a memory
  breakdown (programs, kernel, cache, buffers, free), then a sortable table of
  processes with their user, pod or service, memory, CPU, threads and state, or
  grouped by pod and service. Needs the node agents.
- **Pods**: filter by name, IP, node or image; by namespace, node and health.
  Click a pod for its containers, labels and its **logs** (choose the
  container and how many lines, filter, follow live, wrap, copy, save).
- **Workloads**, **Network** (the API server, pod and service address ranges;
  every node address; ready-to-copy addresses for each NodePort and
  LoadBalancer service on every node; ingress hostnames; and an **address
  book** of every node, service, ingress and pod IP in one searchable table),
  **Storage**, **Events** and **Alerts** (a node not ready, hot, out of memory
  or disk, a crashing or stuck pod, a workload with missing replicas...).
- **Hardware**: what every machine is made of and how fast it is. Network cards show current speed, link state, driver-reported duplex, and USB attachment when the driver reports them. The **Network access** page warns on half-duplex links; it never changes speed or duplex automatically. Also includes **Maintenance**, **Cooling** and **Laptop lid** tabs (see "Looking after the hardware" below).
- **Network access**: choose local access, this device plus Tailscale, or a trusted LAN plus Tailscale for the dashboard and the same key-protected `/api/v1` gateway. Tailscale Serve stays tailnet-only; Funnel is a separate public endpoint with its own confirmation. No router port-forward is needed for Tailscale.
- **Add devices**: from the dashboard host, probe a worker's SSH public-key fingerprint, verify it out of band, then let Nodeyard install and join it over existing SSH keys. The web flow does not ask for passwords; it requires non-interactive admin access on the target.
- **Guided tour**: a short walkthrough of the dashboard with links to the relevant pages. It makes no changes.
- **Cleanup**: pods nobody has used for a while, removed by a policy you control (see below).
- **PwnForge**: host the PwnForge cybersecurity training platform on the
  dashboard's machine, if you want it (see below).
- **Desk**: quotes you can click through and edit (the built-in ones list
  their sources).
- **AI**: see below.

Settings also has a confirmed **Restart Kubernetes** action. Workers restart one
at a time before the control node; the dashboard waits for nodes to return.

The **Fix** dialog lists nodes that aren't Ready. For a node that went
missing after its network cable was unplugged and plugged back in,
**Reconnect** (or **Reconnect missing nodes**) runs `nodeyard relink` and
brings it back without a reboot. See "When a node drops off after its cable
was unplugged" in [k3s.md](k3s.md).

Also: search everything with `Ctrl K` or `/` (names, IP addresses, ports),
numbers `1`-`9` and `0` switch sections, `r` refreshes, `Space` pauses live
updates, `t` switches theme, `?` lists the shortcuts. Click any address to
copy it. Download a JSON snapshot with the button in the top bar.

## The node agents (processes, clock speeds, temperatures)

The kubelets can't say which programs run on a machine or how fast its CPU is
going. `sudo nodeyard dashboard agent install` (or the button on the Processes
page) runs a tiny read-only program on every node as a DaemonSet (a
`python:3.12-alpine` pod with the host's process view, no extra privileges,
nothing written, 96 MB limit). It reads `/proc` and `/sys` and answers only the
dashboard, which holds the shared token. Command lines are cleaned of anything
that looks like a password, key or token before they leave the node.
`dashboard agent remove` takes it away again.

## AI: chat, models, search, API

The **AI** page has four tabs.

- **Chat**: a full chat window with the model running on your cluster. Replies
  stream in word by word with formatting and code blocks (with Copy), the speed
  (tokens per second) is shown under each answer, and there is a Stop button.
  Pick the model at the top (the split model, or any Ollama model on any
  machine), keep several conversations, set a system prompt, creativity and
  reply length under Settings. Attach, drop or paste up to 10 text/code/data
  files and images per message. PNG, JPEG, WebP, GIF and BMP images are resized
  in your browser and sent as visual input; the chat can transcribe them for
  OCR when you use a vision-capable model. Image data stays in the current
  browser session, so reattach images after a reload. When a model sends a
  reasoning stream, an expandable **Model reasoning** panel opens while it is
  responding and remains available afterward. Conversations are saved in your
  browser only.
- **Models**: the split model (Chat, **Unload** to free its memory on every
  machine while keeping the download, **Load** to bring it back, a progress
  check, a speed test, **Force stop** to immediately stop its servers and
  pending downloads while keeping saved files, and Remove) and, if you use Ollama, every model on every
  node with **Load** / **Unload** from memory, **Download** (a name like
  `llama3.2:3b` or `hf.co/owner/repo:Q4_K_M`) and a button that sets Ollama up
  across the cluster. Tasks show their live output in a window with a **Cancel**
  button while they are running.
- **Find models**: search Hugging Face for GGUF models (sort by downloads,
  likes, trending or recent), open one to see its files with size and whether
  each **fits your cluster's free memory right now** (shared across machines or
  on one), then **Run split** (pick the machines, context length and API name;
  it replaces the running model and keeps the old download), **Run on Ollama**
  or copy the command.
- **Already downloaded** models stay visible as **last seen** for up to 30 days
  if Kubernetes briefly omits a node during restart; the inventory refreshes
  when that node reconnects.
- **API**: your base URL, model name and key, and copy-ready examples: curl,
  streaming, Python (OpenAI library and plain requests), JavaScript, editor and
  chat-app settings, and Ollama's own API.

Chat goes from the dashboard server to the model's own API; the server API key
never reaches your browser unless you press *Reveal* in Settings.

### No API key on your own network

With the model gate (`sudo nodeyard ai gate install`, see [AI workloads](ai.md))
the model's OpenAI-compatible API on port 31435 needs **no key from your own
machines, LAN or Tailscale**, and still needs it from anywhere else, such as a
router port-forward from the internet. The gate decides by the address a
request really comes from and never trusts `X-Forwarded-For`.

## How it works and what it can see

`server.py` (Python standard library only) asks the Kubernetes API, using the
server's admin kubeconfig, for nodes, pods, workloads, services, ingresses,
volumes and events, and asks each node's kubelet for its CPU, memory, disk and
network usage (so the numbers are right even when a machine's host name differs
from its node name, which confuses the cluster's metrics service). It never
reads Secrets. Pod logs are shown as the containers write them, so a program
that logs a password will show it there.

## Security

- **Sign-in.** Anything beyond this machine needs the password, and
  `--listen` to a non-local address is refused without one. Sessions are
  12-hour `HttpOnly`, `SameSite=Strict` cookies; the password is compared in
  constant time; repeated wrong guesses lock the address out.
- **No cross-site tricks.** State-changing requests must come from the page
  itself (a custom header, `application/json`, and an `Origin` that matches),
  which another website can't send. No CORS headers, a strict
  Content-Security-Policy, `X-Frame-Options: DENY`. A loopback-only dashboard
  without a password rejects requests addressed to any other host name (DNS
  rebinding).
- **What a signed-in user can do.** Chat with the models, and run, unload or
  remove them: the page starts one of a short fixed list of nodeyard commands
  (arguments are validated against strict patterns; nothing is passed through
  a shell). That is why the service runs as root (the kubeconfig is
  root-only), under a locked-down systemd unit: no privilege escalation, no
  capabilities, private `/tmp`, read-only system, writes only to nodeyard's own
  state, 400 MB memory limit. See it with `sudo nodeyard dashboard start --dry-run`.
  Treat the password like a root password for the cluster's AI features.
- `sudo nodeyard dashboard stop` removes the service and its firewall rule.

## Troubleshooting

**The page won't open**: is the service running (`sudo nodeyard dashboard
status`; `journalctl -u nodeyard-dashboard -n 30`)? Over Tailscale, is
Tailscale connected on both machines? Without Tailscale, the SSH tunnel must
be open.

**"Too many wrong passwords"**: wait 5 minutes, or set a new password on the
server with `sudo nodeyard dashboard password`.

**Processes shows "Turn on the node agents"**: install them (button, or
`sudo nodeyard dashboard agent install`). The first start downloads a small
image on each node.

**A node's disk or network is empty**: the server couldn't reach that node's
kubelet through the API; check `sudo nodeyard doctor` on it.

**Chat says the model isn't ready**: see the AI page, Models tab: it may be
downloading, loading, or unloaded (press Load).

**Port 9092 is taken**: `sudo nodeyard dashboard start --port 9093`.

**A chat answer stopped with "Lost the connection"**: the page tried for 3
minutes. Press **Resume the answer**; if the dashboard restarted in between, the
answer is gone and the message says why it restarted.

**Tuning's Restore defaults**: puts back the values the machine had before
nodeyard first changed it (saved on the machine at the time). Machines nodeyard
never changed are left alone by Reset all.

## Control API

There is one server API key for yardcode, the dashboard's `/api/v1` control/chat API, and every split-model deployment. New models inherit it;
if a deployment was made with a different key, Settings > **One shared API key** can adopt the running model's key (without restarting it),
or set/rotate the shared key and restart the model with it. The macOS app uses this same key. Ollama does not have native API-key support;
use it through the dashboard's key-protected `/api/v1/chat/completions` gateway, and do not expose Ollama's own port directly to untrusted networks.

The dashboard's browser sign-in password remains a separate web-session credential. A signed-in dashboard session can use the control API
without sending a bearer key, while external clients use the shared server API key. Deleting models, running commands and changing settings are not
available in the control API: those actions need a signed-in dashboard session.

### Hermes Agent and OpenAI-compatible clients

In Hermes, choose an OpenAI-compatible provider and use the dashboard origin plus `/api/v1` as the **base URL** (for example,
`https://nodeyard.example/api/v1`), with the shared server API key. Do not use `/api/v1/models` as the base URL. `GET /api/v1/models`
now returns the OpenAI `object: "list"` and `data` fields Hermes expects, while retaining Nodeyard's `models` and `downloads` fields for
existing clients. The OpenAI list contains only ready chat targets; use each returned `id` as the model name. Chat requests go to
`POST /api/v1/chat/completions` and are streamed as OpenAI-compatible server-sent events.

```sh
KEY=...   # the server API key
curl -H "Authorization: Bearer $KEY" http://DASHBOARD:9092/api/v1/status
curl -H "Authorization: Bearer $KEY" http://DASHBOARD:9092/api/v1/models
curl -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"model":"qwen2.5-coder-7b.gguf"}' \
     http://DASHBOARD:9092/api/v1/models/load          # -> {"job": "ab12..."}
curl -H "Authorization: Bearer $KEY" 'http://DASHBOARD:9092/api/v1/jobs?id=ab12...&since=0'
```

| Endpoint | |
|---|---|
| `GET /api/v1/status` | what is loaded and whether it is ready |
| `GET /api/v1/targets` | model targets that can receive chat requests |
| `POST /api/v1/chat/completions` | streamed OpenAI-compatible chat through the selected target |
| `GET /api/v1/models` | OpenAI-compatible `data` list of ready chat targets, plus Nodeyard's downloaded-model inventory and running downloads |
| `POST /api/v1/models/load` `{"model": "file.gguf"}` | switch to a downloaded model (old files are kept) |
| `POST /api/v1/models/unload` | free the cluster's memory |
| `POST /api/v1/models/download` `{"repo": "owner/name", "file": "x.gguf"}` | download a GGUF file |
| `GET /api/v1/search?q=words`, `GET /api/v1/files?repo=owner/name` | find models on Hugging Face |
| `GET /api/v1/jobs?id=ID&since=N` | progress of a task |

`yardcode models ...` uses it ([yardcode/README.md](../yardcode/README.md)).

The native macOS chat app also uses this API and the shared server key. See [macOS app setup](macos.md).

## When the connection drops mid-answer

Every answer (the AI page, the Desk and Galaxy chats, the AI with skills) is
written into a numbered list of events on the server, and the page reads it.
If the connection drops (Wi-Fi, a laptop waking up, a proxy, the dashboard
restarting), the page says "Connection lost, reconnecting" and picks the
answer up where it was while the model keeps working; it never asks the model
twice. If the page closes, the answer is kept, and **Resume the answer** in the
chat fetches it. An answer nobody reads for 5 minutes is stopped, so it doesn't
hold the model. The native apps' API sends a keep-alive every 15 s while the
model reads a long prompt.

The service file sets `OOMPolicy=continue`: if the kernel stops one of the
dashboard's helpers for memory (a yt-dlp lookup, the DJ voice, an AI helper),
the dashboard itself keeps running. Why it last restarted, if it did, is in
`journalctl -u nodeyard-dashboard` ("The dashboard's previous run ended
because ...").

## AI permissions and web search

**AI › Permissions** sets how much the AI with skills may do without asking
(Ask me first, Auto-accept, Allow everything) and whether it may search the
web: **Automatic**, or **Off**. Off is enforced by the server for every chat
and model: the web, Wikipedia and arXiv tools are taken away, Research and the
"search first" option refuse, your registered search APIs aren't offered, the
native apps' browser-search tools are dropped, the code tools' sandbox can't
reach the internet, and the model is told not to claim it checked anything
online. `/search on|off` changes it from a chat; `/nosearch your question`
sends one message without search.

## Chat settings

Each chat has Settings: the reply length (**No limit** removes the cap), **context compression** (when the conversation nears the
model's context length, older messages become a short summary the model writes; **Compress now** does it at once), and **Web search**
(each question is searched on the internet, the best pages are read, and the model gets the text with its sources; needs yardcode
next to nodeyard on the server and never fetches private network addresses).

The permanent **Settings → AI chat defaults** card sets the starting system prompt, creativity, reply length, model context length,
compression, web search, skill selection, code behavior and file preference for new chats. Changing these defaults does not alter an
existing chat; its own Settings remain in effect. The default context length is used when starting a downloaded model. A model that is
already running keeps its current context length until it is started again.

## Chat: commands, plugins and running code

- **`/` commands**: type `/` in the message box for a menu: `/help`, `/new`, `/compact`, `/model`, `/models`, `/unload`, `/max`
  (`/max none` = no reply limit), `/web`, `/search`, `/nosearch`, `/skills`, `/plugins`, `/system`, `/temp`, `/run`, `/fix`, `/autofix`, `/retry`, `/stop`, `/copy`,
  `/export`, `/context`, `/files`. A message that really starts with a slash: type `//`.
- **AI skills** (chat Settings): **Choose automatically** lets the model select from every available skill when useful: search the web and read pages, look things up on Wikipedia or arXiv, get the
  weather, calculate, keep a task list, run Python (code interpreter) or use files and shell. Every tool call shows as a card;
  anything that runs code or changes things asks first (Allow / Allow for this chat / Deny). Python, files and shell run as the
  terminal user (never root), and never through public access. Needs yardcode next to nodeyard (the installer does that). Turn automatic selection off with `/skills off` to pick individual skills; use `/skills on` to turn it back on.
- **Run the AI's code**: python, bash and javascript blocks have a ▶ Run button. The code runs on the server as the terminal user
  (30 second limit, never through public access) and its output shows under the block; "Ask the AI to fix it" sends the error back.
  **Run and fix code automatically** (chat Settings, off by default) does that after every answer, up to 3 tries.

## Choosing the model in the AI tab

The **AI model** menu lists the models downloaded on your machines. Picking one only selects it: the page says it will be loaded when
you send your next message, and sending does the rest (switches to it, keeps the old model's files, shows the progress, and sends
your message once the model answers). If the running model was unloaded, sending loads it again. For the machines and context length,
use the Models tab.

## When the AI makes files

By default the AI only delivers a file (a card you can view, copy or download; a .zip for several) when you ask for one: "give me
that as a .py file", "make me a file with…", "download it as a zip". Ordinary requests ("write me a script") stay in the chat as code
blocks that you can run. Change it per chat in Settings > Files, or with `/files ask`, `/files always` (every script, page and
document becomes a file) or `/files never`.

## Voice: read aloud and voice chat

Every answer has a 🔊 **Read aloud** button; **🔈 Read aloud** in the chat header (or `/read on`) reads every answer
sentence by sentence while it's written. **🎙** next to Send (or `/talk`) starts **voice chat**: it listens, sends what
you said when you pause, reads the answer aloud, then listens again; tap it to interrupt, send now or end (Esc ends).
Voices are the computer's own (chat Settings: voice and speed; automatic picks the most natural one).

Browsers only allow the microphone on **https://** pages. Give the dashboard a secure address on your tailnet:

    sudo nodeyard dashboard https on

Then a browser that opens the plain address (http://TAILSCALE-IP:9092) is sent to the https:// one; the API, the Mac app,
SSH tunnels (localhost) and `?http=1` stay on http://. (A certificate can't be made for the bare IP, so the name is used.)
It uses Tailscale Serve (your tailnet only, a real certificate) and needs MagicDNS and HTTPS Certificates turned on
for the tailnet (login.tailscale.com/admin/dns) and the dashboard listening on its Tailscale address
(`dashboard start --listen auto`). Speech recognition is the browser's: Chrome sends the audio to Google; Safari can
do it on the computer. The Nodeyard AI Mac app has voice chat too and needs neither.

**Safari answers `{"ok":false,"error":"Not found."}` where other browsers open the page.** That comes from the
dashboard turning away a visitor who reached the tailnet address from the internet, and it means Safari is not using
your tailnet for that request even while Tailscale is connected. With public access on, Tailscale Funnel covers the
whole https port, and `NAME.ts.net` resolves in public DNS to Tailscale's ingress, so anything that looks the name up
outside your tailnet arrives as a stranger. iCloud Private Relay does exactly that: it carries Safari's browsing, DNS
included, out through Apple. Turn off **Limit IP Address Tracking** for that network (System Settings > Wi-Fi > the
info button), or open the plain address instead, `http://NAME.ts.net:9092`, which Private Relay leaves alone because it
only handles ports 80 and 443.

## AI galaxy (the 3D screens)

Sidebar › **AI galaxy** opens `/g3/`, a copy of
[homelab-galaxy-dashboard](https://github.com/NetworkBound/homelab-galaxy-dashboard) (MIT) fed from k3s:

| Page | For | What it shows |
| --- | --- | --- |
| `/g3/` (the wall) | a desk monitor | the network in 3D: internet, router, cluster network, every node with its physical addresses and measured traffic, pods; panels; "Ask the homelab LLM" |
| `/g3/nexus` | a TV across the room | every node as a galaxy, its pods as stars coloured by category (AI, media, network, monitoring, web, infrastructure; red when stopped), the clock, a status headline, node cards |
| `/g3/desk` | a spare panel | the older flat HUD |

Data comes from nodeyard itself: nodes and pods from Kubernetes, CPU, memory, disk and GPUs from the node agents, each
node's network rate from its kubelet, addresses from the node agents (wired, Wi-Fi) and Tailscale, problems from the
dashboard's alerts (a node down counts as "host down", a failing pod as a warning), the split model's RPC traffic as a
flow while it answers. The AI box asks the running model with a short summary of the cluster. A light, 2D version that
also works on phones stays at `/#galaxy`.

Press **Tab** on any of them for the controls (Esc or a click outside closes them):

| Control | Choices |
| --- | --- |
| Camera (wall) | **Auto tour** (every stop in turn), **Overview** (stays on the whole cluster), **Manual** (drag to orbit, scroll to zoom) |
| Camera (Nexus) | follow the wall's tour, or its own |
| Layout (wall) | all panels, or scene first (two slim bars) |
| Panels | shown or hidden (they stay up while the camera tours unless you hide them) |
| Display | Wall, Showcase, Ops, Night, Alert (all open screens switch together) |
| Screen | Wall, Nexus, Desk, full screen, back to nodeyard |
| Look | cinema bars, colour grading, privacy (hides names), extra camera moves |

The camera, layout and panel choices are remembered by that browser. Their keys still work: 1-5 display mode, H panels,
F layout, C cinema bars, G grading, P privacy, M an extra camera move; on Nexus, Space free roam and P showcase.
Dragging or scrolling the wall takes the camera for 25 seconds, then the chosen camera mode carries on.

## Terminals

The Terminal page lists this server, every cluster node and every device on your tailnet (from `tailscale status` on
the server), and opens a shell on any of them, several at once in tabs that survive a page reload:

| Button | What it opens | Runs as |
| --- | --- | --- |
| Shell (this server) | a login shell, started by systemd outside the dashboard's sandbox | the terminal user (whoever ran `sudo nodeyard dashboard start`) |
| Shell (node) | a short-lived helper pod on that node (busybox, privileged, host PID and network) enters the machine's own namespaces | the terminal user, if that account exists there |
| Root shell | the same, as root | root |
| Checks | read-only checks for a node that drops out (boots, k3s agent errors, OOM/link/GPU/power kernel messages, pressure, disk, network, clock, temperature), then a root shell | root |
| SSH | `ssh` from the server to the device's Tailscale (or LAN) address; its keys, or type the device's password in the terminal | the user you type (default: the terminal user) |

Node shells don't need SSH keys, but they need the node's kubelet to start the helper pod (namespace
`nodeyard-shell`, image `busybox:1.36`): for a node that isn't Ready, use SSH. The helper pod is deleted when the
terminal closes, any left over are removed when the dashboard starts, and each expires after 12 hours regardless.
Each node's details also have **Terminal** and **Run checks** buttons. The page opens a shell on the server that
serves it by itself. Rules: the dashboard password is asked again before terminals open, then not for 10 minutes in
the same sign-in (like sudo), requests through public access are refused, only devices the server found itself can be
picked (not an arbitrary address), idle terminals close after 30 minutes, and at most 8 are open (4 on cluster nodes).

## Device connections

The Nodes page has a **Connections** card (also in the Mac app: Manage › Nodes). For every machine it shows the
Wi-Fi/LAN address and the Tailscale address separately, whether each answers, how fast, and which one the dashboard
uses.

- **Where addresses come from**: the node agents report every network interface with its address, whether it is
  wireless, and Tailscale's interface; Kubernetes adds its own node addresses. Devices never register themselves, so
  nothing on the network can claim to be one of your machines.
- **Identity**: a device is its machine ID (from Kubernetes), not its name or address. A new DHCP lease, a new
  Tailscale address or a rename keeps its history and settings.
- **Checks**: each path is checked on its own, every 60 seconds by default, by connecting to the node agent (port 9093)
  and the kubelet (port 10250), never by ping. "Agent not answering" means the machine is up but its agent isn't. All
  checks run in parallel with a 2-second timeout, so an offline machine doesn't slow the others.
- **Address changes**: a new address is used only once it answers. Until then the last address that worked is kept,
  shown as "last known good", and the change appears under **Recent connection changes**.
- **Failover**: with "Automatic", Wi-Fi/LAN is used while it answers and Tailscale otherwise; you can prefer one path,
  or turn failover off. The dashboard reads a node agent through the other verified address when its usual one fails.
- **Settings** (per device): automatic discovery, following address changes, failover, monitoring, the check interval
  and timeout, each path on or off, and a manual address or host name per path. A manual address is never replaced
  automatically and only shows as working once it answers. **Reset everything to automatic discovery** returns to the
  defaults.
- Settings and the last known addresses are kept in `/var/lib/nodeyard/dashboard/devices.json`.

Limits: addresses come from the node agents; without them only Kubernetes' node address is known. The node agent
reports IPv4 addresses. Tailscale must be connected on the dashboard's own machine for its Tailscale checks to pass.

## Looking after the hardware

The Hardware page's **Check this machine** reads, as root and read-only: the
kind of machine (firmware chassis type, Raspberry Pi model, virtual machine),
memory slots, fans and whether Linux may set them, CPU throttle counters, disk
health (SMART, if smartmontools is installed), battery wear and how lid events
are handled. Then:

- **Maintenance** lists what to do for each machine (clean the vents, add
  memory, replace a hard disk, check a fan...) with steps, tools, difficulty,
  benefit and risks, and what each one is based on. Routine advice says so;
  nothing is called a repair without a measurement.
- **Cooling** shows fan speeds. An idle profile (idle speed below an idle
  temperature, full speed from a higher one) is offered only where Linux can
  really control the fan: a writable hwmon fan (desktops' Super I/O chips) runs
  a small `nodeyard-fan` service, and a Raspberry Pi 5 gets the firmware's own
  `fan_temp` settings in config.txt. Above the emergency temperature, or if the
  sensor can't be read, the fan goes back to the firmware at full speed, and
  the CPU's own throttling and shutdown limits always apply. Laptop and mini PC
  fans run by their embedded controller can only be read.
- **Laptop lid** sets what closing the lid does on battery, on mains power and
  when docked (suspend, hibernate when it can work, shut down, or keep
  running), as one systemd-logind (or elogind) drop-in,
  `/etc/systemd/logind.conf.d/90-nodeyard-lid.conf`, read back from the
  running logind. Files that override it, desktop power managers and acpid are
  listed as conflicts.

Every change is shown in full before it runs and has a restore button. Not
everything can be tested without the hardware: a firmware may still override
a fan Linux was allowed to set.

## Cleanup

Pods whose containers stopped a while ago (finished jobs, crashed one-off pods,
evicted pods) pile up. **Cleanup** lists the ones unused for longer than the
policy (12 hours by default) and why, and removes the ones you pick. Last use
is when the containers stopped, never the pod's age, and a pod with no stop
time recorded stays. Running pods, kube-system, protected pods (your list, or
the label `nodeyard.io/keep=true`) and pods that mount a volume claim or a host
folder are never removed, and removing a pod deletes nothing else. Automatic
cleanup (every 30 minutes) is off until you turn it on after seeing the
policy; changing the policy pauses it, and its dry-run mode only logs.

## PwnForge

The PwnForge page installs [PwnForge](https://github.com/Codemanhtmlpythoncss/pwnforge)
on the dashboard's machine (code in `/opt/pwnforge`, data in
`/var/lib/pwnforge`, its own `pwnforge.service` running as the unprivileged
user `pwnforge`) and starts, stops and updates it. **Turn hosting on** / **off**
starts it (and at boot) or stops it. It listens on this machine only by
default; **Your tailnet** or **LAN and VPN (all host interfaces)** can be
chosen (all interfaces only after its administrator account exists, and with
an explicit OK). The all-interface setting lets connected OpenVPN users reach
the site when the VPN is configured and the host firewall allows its web port.
Keep the firewall enabled and never forward the PwnForge web port from the
router; all-interface binding itself is not an internet access control. The
page shows its health, its log (with
secrets hidden), diagnostics and the training machines with their network
isolation; they are started, stopped and deleted through PwnForge's own
`pwnforge env` commands. The dashboard works the same without it.

### Reach lab machines from another device

On the PwnForge page, open **Direct lab access** and choose **Enable direct
access**. Approve the advertised private lab subnet once in the
[Tailscale admin console](https://login.tailscale.com/admin/machines). macOS
automatically uses approved Tailscale subnet routes. On Linux, if the route is
not active, enable route acceptance with
`sudo tailscale set --accept-routes=true`. Then use the lab machine's private
IP directly (for example, `ssh user@10.200.0.103`). `nc -vz 10.200.0.103 22`
checks whether SSH is reachable.

For devices on the same Wi-Fi or wired network as the server, the dashboard
also provides macOS and Linux client installers. The optional `pwnforge`
helper keeps a local-network route available as a fallback and yields to an
active Tailscale route. Use the server's LAN address shown by **Check routing**
as the helper's second argument; a `100.x.y.z` Tailscale address is not a LAN
gateway. Example: `pwnforge install 10.200.0.0/16 192.168.1.123`. Check it with
`pwnforge status` or `pwnforge test 10.200.0.103 22`.

For a temporary macOS route while on that same LAN, use the built-in BSD
`route` command, not Linux's `ip route` command:

```sh
sudo route -n add -net 10.200.0.0/16 192.168.1.123
route -n get 10.200.0.103
sudo route -n delete -net 10.200.0.0/16 192.168.1.123
```

Replace `192.168.1.123` with the server's actual LAN address. If a route lookup
shows `utun…`, macOS is using Tailscale. The dashboard helper keeps the lab
machines isolated from internet and other lab networks while allowing replies
to reach the connecting Mac/Linux device.

## Plugins and the activity log

**Settings › Plugins** lists every tool area the AI and these pages can use: what it does, which clients use it
(dashboard, Mac app, yardcode), what it is allowed to change, and whether it works right now (a live check: yardcode's
web tools installed, a model ready for research, the terminal user set, devices answering...). The list is also at
`GET /api/plugins` (and `/api/v1/plugins` with the API key).

| Plugin | Can be turned off | When off |
|---|---|---|
| Web search and page reading | yes | `/api/ai/web` and `/api/v1/web/tool` answer 403; the chat's web skill disappears |
| Research Mode | yes | research routes answer 403 |
| Reference tools (Wikipedia, arXiv, weather, calculator, tasks) | yes | those chat skills disappear |
| Python, files and shell | yes | the Run button and those chat skills stop |
| Terminal | yes | the Terminal page's routes answer 403 (every terminal: server, nodes, SSH) |
| Device connections | yes | checks stop and its routes answer 403 |
| Model management, Doctor, Images and OCR | no (core) | |
| Agent Browser, Use this Mac | in the Mac app | controlled by the app's own settings |
| Software installation | | not built: install packages on a node yourself |

**Settings › Activity** shows the audit log: every change made through a plugin's routes (model actions, research,
web tools, device settings, automatic unloading, plugin switches) with the time, the route, who did it (signed-in page,
API key or public access), a short summary built only from known harmless fields, and the result. Request contents,
keys, passwords and file contents are never written. The log is `/var/lib/nodeyard/dashboard/audit.jsonl`, rotated at
5 MB.

