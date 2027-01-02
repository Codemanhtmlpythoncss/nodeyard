# Changelog

All notable changes to nodeyard are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and nodeyard uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0.0,
each minor release completes one phase of the [roadmap](docs/STATUS.md).

## [Unreleased]

### Changed

- **The address you set for a machine is the one that is used.** An address typed under Nodes > Connections is now the one the dashboard checks, reads the node agent at, opens terminals to and shows, before any address it finds by itself. Host names work there and when adding a device, not only IP addresses.
- **Max for RAM uses the graphics card and the RAM together.** On one machine with a card, a context too long for the card now moves part of the model to RAM (slower) instead of failing to load. When the whole model fits on the card, Max for RAM keeps it there, or picks 16384 tokens if that is more. Worker pods may also use what their machine has free, so a long context isn't killed while it loads.
- **"Status unknown" says what is wrong.** A node Kubernetes hasn't heard from is shown as *Up, not reporting* (the machine answers) or *Offline* (nothing answers), and only as *Status unknown* until it has been checked.

- **The public model API on 443 shares the port with the tailnet dashboard.** The dashboard's tailnet-only address stays plain `https://NAME.ts.net/`; the model API is mounted at `/v1` and the control API at `/api/v1` beside it. Internet (Funnel) visitors get only those two: the dashboard answers 404 to any request through the tailnet address that Tailscale didn't sign with a tailnet person (`Tailscale-User-Login`), so tagged devices use the http:// address there. Only a public dashboard on 443 still moves the tailnet address to 9443, and an earlier move to 9443 goes back on the next `public on` / Save ports. Settings shows the Dashboard port picker only while the dashboard is public.

### Added

- **Sign in to the iPhone app with an API key.** The app takes the server address and a named key (`ny_...`) instead of the password. The key's new *iPhone app* permissions (sign in, overview, logs, music, actions, terminal) decide which tabs and screens show and which dashboard routes answer; settings, passwords, plugins and the key list never do. A key that is turned off or past its end date is signed out at once.
- **More API key controls.** A key without *Load models* can't start a model by chatting with it (`409 model_not_loaded`). Keys can have an end date and a longest reply (a cap on `max_tokens`).
- **A slider for the context length.** Loading a split model now has a slider from 0 to the most the machines' memory can hold. It shows how much RAM would be left free on each machine while you move it and the least to leave free, and it already takes off the RAM in use now and the model itself. (A split model that is running counts as free: it unloads first.)
- **Find out why the model times out.** `sudo nodeyard ai split diagnose` (`--quick`, `--json`) checks every step between the server and the model, says which one fails, why and what to do, and shows the model's last log lines. The dashboard has the same check: **Check connection** on the split model's card, and **Find out why** under a chat error or a failed keep-warm ping. Those errors and the log now say the reason too, not only "timed out".
- **Tailscale as a fallback for the LAN.** While a node's LAN address doesn't answer but its Tailscale address does, its cluster traffic goes through Tailscale, so it stays Ready and can run models; it goes back when the LAN works again:
  - on by default where Tailscale and the reconnect timer are; `nodeyard tailscale-fallback status|on|off`, or the setting `network.tailscale-fallback`;
  - a machine must prove itself with a certificate from this cluster first;
  - both the server and the worker need this version: `sudo nodeyard relink-watch install --all` on the server sets up every Ready node;
  - while only the server has it, the server still switches its own stuck port off and on (at most once an hour), which can let the node report in again.
- **Workers report a changed address by themselves.** When the router gives a worker another IP address, its reconnect timer puts the new one in the k3s service and restarts `k3s-agent`, so the server and the dashboard use it. The server's own address is never changed.

- **Compressed requests.** `/api/v1` takes gzip `POST` bodies from clients that use the server API key (`Content-Encoding: gzip` or `Content-Type: application/gzip`), so small clients on mobile data (like the ESP32 terminal) send less. Unpacking stops at the route's normal size limit, and sign-in and browser-session requests are never unpacked.
- **Public ports in Settings.** Dashboard > Settings > Public access has Model API and Dashboard port pickers (443, 8443, 10000), and `sudo nodeyard public port --api 443 --dashboard 8443` does the same from the shell. Whatever is public moves to the new port at once. Saving 443 from the tailnet https:// page warns first and then opens the page at its new :9443 address.
- **Load progress in `/api/v1/status`.** While a split model loads, `model.load` gives its phase and percent, so small clients (like the ESP32 terminal) can show a bar.
- **Public access: pick the ports.** `sudo nodeyard config set public.api-port 443` (model API + control API) and `public.dashboard-port` choose any of Funnel's ports, 443, 8443 or 10000 (defaults 10000 and 8443). 443 gets through most school and work firewalls that block the others:
  - run `nodeyard public on` again after changing one; it takes ours off the old port first, and `public off` and `public status` find them on whichever port they are;
  - while a public port is 443, the dashboard's tailnet-only `https://` address moves to port 9443 so it never goes public, and the dashboard doesn't mistake a public address for it.

- **Public control API: list, load and chat with models from the internet, dashboard stays private.** `nodeyard public on --api` now also publishes a short list of `/api/v1` calls at `https://NAME.ts.net:10000/api/v1` (next to the model API at `/v1`):
  - `GET status`, `targets`, `models`, `jobs`, and `POST models/load`, `models/unload`, `chat/completions`;
  - the server API key is always needed, and wrong keys are rate-limited as before;
  - every other path answers 404, so chats, settings, downloads and the dashboard page are not reachable;
  - it's refused (403) when the dashboard has no password, and is skipped when the dashboard doesn't run on this machine or listens only on the LAN.

- **Cluster stats over the server API key.** `GET /api/v1/cluster` gives every machine's CPU, memory, disk, network, temperature and live GPUs (use, memory, temperature, power), the cluster totals, open alerts by level, and a short history per machine (`?points=`, 60 by default) in one small JSON reply. It reads the dashboard's last poll, so desktop widgets (such as LiveWall's Nodeyard widgets) and scripts can call it every few seconds. Read-only.

- **Train AI over the server API key.** `GET /api/v1/train/status` (a compact summary to poll, with a thinned loss curve), `GET /api/v1/train/models`, `POST /api/v1/train/chat` and `POST /api/v1/train/stop`, so desktop widgets (such as LiveWall's Nodeyard widgets) and scripts can follow training and chat with a trained model without the dashboard password. Starting runs and deleting models still need the page.

- **Train AI: merge the ticked files into one, with a trigger for a style.** Under the data files, *Merge the N ticked files into one* writes a new `.jsonl` file from every ticked file (JSONL, chat JSON and plain text), shuffled so the held-back 5% for testing has some of each:
  - each file can have a **trigger**, a sentence put in front of the first message of each of its conversations. The Shakespeare file gets *Speak like Shakespeare.* by default, so the model learns to speak that way only when a chat starts with it;
  - a file without a trigger is always in the model's normal voice;
  - speaker names are taken off on the way (see Fixed), and the new file is then the only one ticked;
  - a file name that's already used, fewer than 2 files, more than 1 GB in all or too little room on the dashboard are refused.

- **Train AI: plays, stories and novels only when asked for.** Merging plain text with a trigger now makes conversations from it too, so its style comes out only for messages that start with the trigger:
  - a play (the Complete Works of Shakespeare, or any play with "NAME. text" or a name on its own line) becomes each speech answering the one before it in the same scene. Speaker names, stage directions ("Enter …", "Exit", "[Aside]"), ACT/SCENE headings, cast lists and World Library's notices are taken off;
  - each sonnet becomes the answer to "Write me a sonnet." (or a few other ways of asking);
  - any other plain text becomes one reply per blank-line block (one TinyStories story, a paragraph or two of a novel) to the trigger itself; blocks under 200 characters join the next one;
  - new default triggers: *Tell me a story.* for a file with "story" or "stories" in its name, and *Write like a classic novel.* for the Gutenberg novels;
  - plain text without a trigger is cut into pieces as before.

- **Train AI: download and upload settings as a JSON file, with a specification an AI can follow.** A **Settings file (JSON)** card near the top of the Train tab (the Settings card's **JSON file ↑** jumps to it):
  - the file holds the Settings card, what to train and where (data files, the model to continue, keep the best, machines, share / parallel / fastest) and the Stop when card;
  - every key is optional: one a file leaves out keeps the page's value, and a file of just the settings works too;
  - **paste** settings into its box and press **Apply pasted settings** (or ⌘/Ctrl + Enter), or upload a `.json` file. A whole AI reply works: ```` ```json ```` fences, a sentence before or after and curly quotes are dealt with. **Copy current settings** copies what's on the page as JSON;
  - an upload is checked first and nothing is applied until it's clean: unknown keys (with "did you mean"), wrong types, out-of-range values and a width that doesn't divide by the heads are all listed; missing data files or machines are left out with a note;
  - **Settings JSON specification** (in that card) lists every key's type, allowed values, default, meaning and a rule of thumb, with an example and the rules;
  - **Copy for an AI** copies that specification plus your saved models, data files, machines and current settings, ready to paste into any AI chat with what you want; **Download specification** saves the same text as a `.md` file;
  - Start now reads its ranges from the same specification (`trainsettings.py`), so the file, the docs and training can't disagree;
  - loading a preset or a file now also updates a box you had typed in.

- **Train AI: full screen for the whole network.** A **Full screen** button next to the zoom controls (or F on the picture) lets the network fill the screen:
  - the tabs and zoom stay along the top;
  - the clicked neuron's formula sits beside the network, or under it on a phone;
  - it uses the browser's own full screen where it can, and fills the page where it can't (iPhone);
  - Esc clears the clicked neuron first, then leaves full screen.

- **Train AI: a Placeholders tab for the whole network.** *The whole network, every neuron* now has three tabs, and **Placeholders** opens first:
  - it draws only the part your data goes into and comes out of, in one unbroken piece: input x → Block 1 hidden → Block 1 out → Block 2 hidden → … → output, with no layer-norm columns and no attention gaps;
  - every value is a letter: each neuron is labelled x₇, h₁₀₆, o₂₂ or p₄₄₃, its bias's letter (b₁₀₆) sits above it, and the lines are plain grey (they show which neuron feeds which, not the weights);
  - clicking a neuron gives its calculation with Σ and letters only, for example hⱼ = GELU(Σᵢ oᵢ · W₁[j, i] + bⱼ), then that one neuron's sum written out, and draws its lines to every neuron on each side;
  - if a run has no line data (from a training machine without the update), it draws an even sample of the connections;
  - **Live values** and **Biases & formulas** are the same as before.

- **Train AI: your whole network in one zoomable picture.** *Your model's network* (in *4 · Inside the model* and *Learn → A whole network*) now draws every neuron of the feed-forward network at once, left to right:
  - the **input** (the numbers the token becomes);
  - each block's feed-forward layer (in → hidden GELU neurons → out);
  - the final layer norm;
  - the **output**, one neuron per token with its name and probability.

  Attention and layer norm sit in labelled gaps between them. Lines are the real weights, blue adding and red subtracting: every weight where there's room, otherwise the strongest into each neuron.
  - Two modes. **Live values** colours each neuron by its number for the token you choose. **Biases & formulas** colours it by its bias and writes the bias above it.
  - Click any neuron for the calculation it does, written with Σ, fractions and a placeholder for every input (for example *h*ⱼ = GELU(Σᵢ *a*ᵢ · W₁[*j*, *i*] + *b*ⱼ)), then the same with its own numbers: its bias, all of its real weights and, in *Live values*, every step worked out.
  - Zoom from the whole network down to single neurons, for nets of any size: pinch, ⌘/Ctrl + scroll, double-click (Shift to zoom out), the **− Fit +** buttons, or + − 0 and the arrow keys. Drag to move around.

  The tokenisation now sits in a collapsed section underneath. The worker sends the lines with the trace, as compact top-k weights per matrix, so after updating the training machines press **Run again** to see them.

- **Train AI: your model's network in *4 · Inside the model*.** The tab has a new first view, **Your model's network**, with its own **Model** dropdown listing every model you trained. Opening it picks your model and runs some text through it straight away, then shows the same neuron-by-neuron view as *Learn → A whole network*: the exact tokenisation from its `bpe.json`, every neuron of every layer with its real weights, and the full calculation behind any neuron you click. *Every number* and *Summary + one training step* are still there, one click away.
- **Train AI: Auto-setup to continue.** The *Auto-setup* card in step 3 now has a second button with a dropdown of your saved models (each shown with its weights, steps and loss). Pick one and press **Auto-setup to continue**: it chooses and warms up the machines as before, but plans for the model as it already is. Its shape and tokenizer stay fixed, *Auto* time is what it needs to read the text fully, the learning rate comes from how trained it already is, and *Keep the best* stays on. With no data ticked, it continues on the files the model was trained on, skipping any you've since deleted. If they're all gone, it tells you to choose some in step 2. Then press **Continue training**.

- **Train AI: see a model you trained, neuron by neuron.** *Learn → A whole network* has a **Network** picker: the small demo network as before, or any model you trained. Pick one, type some text and run it, and the lesson shows:
  - **Tokenisation, exactly as your model does it**, from its own `bpe.json`: the pieces the text is cut into, each piece's UTF-8 bytes, then every merge in order (the pairs that could merge with their merge numbers, the earliest-learned one, the new token ID and the tokens after it), and the final token IDs. A new endpoint, `POST /api/train/tokenize`, replays the tokenizer step by step in plain Python on the dashboard and gives exactly the IDs the model uses.
  - **The real network**, drawn like the demo but with your model's weights: the embedding, then for each block the queries, keys and values (per head), attention (each earlier token with its attention weight), the output projection and residual, the GELU feed-forward neurons, and finally the logits and probabilities of the likeliest next tokens. Line thickness is the size of each real weight. Choose the token to follow, the head, and page through every neuron with ▲ ▼.
  - **The exact calculation behind any neuron**: click it to see every input × weight (named `W[row][column]`) with its running total, plus the bias, the dot products and softmax for attention, and the GELU series, each ending with PyTorch's own value.

  The weights come straight from `model.pt`, fetched a few rows at a time with the new `rows=` option of `/api/train/weights`. Traces now keep 9 significant digits, enough to give back every float32 value exactly.
- **Nodes come back after their cable is unplugged and plugged in, without a reboot.** `nodeyard relink` clears the server's old network state for a node that isn't Ready, then restarts k3s on the server only if the node answers but still doesn't report in. The old state it clears:
  - its neighbour (ARP) entry, including one pinned by hand;
  - connection tracking;
  - flannel's forwarding entry, neighbour and route.

  It also warns when two machines answer for the node's address. On a worker it re-announces the machine and unsticks `k3s-agent`. `relink-watch` runs it every 20 s on servers and workers; k3s installs set it up, and on existing machines `doctor --fix` installs it. In the dashboard, Fix → **Reconnect** (one node) and **Reconnect missing nodes** run it, and the not-Ready-nodes check now has this as its fix.
- **Train AI teaches the maths first, simply.** *Learn* starts with **Maths you need**, 12 lessons written for a beginner (about age 14):
  - letters as boxes for numbers (plus negatives, decimals and 1e-3);
  - Σ;
  - lists and the dot product;
  - grids (matrices);
  - squares and square roots (by guess-and-average);
  - e and eˣ (worked as a series);
  - logarithms as the undo button (and −ln p as surprise);
  - averages and spread;
  - turning scores into chances;
  - slopes and the nudge test;
  - the chain rule as gears;
  - loaded dice.

  Each has the idea in one sentence, a try-it widget that shows every step of the arithmetic, "where the AI uses this" and a check-yourself question. Every AI lesson now opens with an *In plain words* summary, and the lessons refer to each other by name.
- **Train AI: every number in the network.** *Inside the model → Every number* runs your text through a model once and keeps every number it computes: embeddings, both layer norms, Q, K and V, every head's scores, softmax weights and outputs, the output projection, residuals, the feed-forward layer and GELU, the final norm, the logits and the probabilities, for every token and layer. A diagram lists every step. Clicking a step shows all its output numbers; clicking any number shows exactly how it was made in + − × ÷: every product of a matrix multiply with its running total, the layer norm's mean, variance and √ (worked by Newton's method), eˣ (halving, a series, then squaring back), erf (its series) and the masked future positions, each ending with PyTorch's own value. *All weights* opens any weight matrix in full, page by page. The dashboard reads model.pt itself, with no PyTorch (`ptread.py`, which never runs anything from the file). The page shows the hand-worked maths and PyTorch agreeing to about 10⁻⁷.
- **Train AI's live charts update after every step.** The trainer reports every step (it used to report every 10), including the gradient norm, so the gradient chart fills from the first step instead of only at validation checks. Logs are relayed from the training machine twice a second, and the page asks for news every 0.7 s while training.
- **Train AI: test the model on your own data until it gets every one right.** *Stop when → it's good enough* has a new prompt set, *From my training data*. It picks 20 or more real exchanges from the ticked files (what the person said, and the reply in the data), from the training text or from the held-out 5% the model never trains on. At every check the model answers each one with its most likely words (no randomness), and its reply is compared with the real one: the same words, or 80%+ of the same words. The pass rate defaults to all of them. The live table shows each reply beside the real one with its % of matching words. Fixed: an old saved "give up after" value could show as an empty box.
- **Train AI: race copies on several machines and keep the best.** When more than one machine is chosen, *Where it trains* asks how they work together: *Share one model* (average weights every ~2 minutes), *Race copies, keep the best*, or *Fastest only*. In a race each machine trains the whole model with its own random seed. When the fastest finishes, or any copy is good enough, the others stop and keep their best checkpoint, and the copy with the lowest validation loss is saved. The live panel shows the results table.
- **Train AI: how to get a bigger model.** The recommendation card shows how big a model each training time allows on the chosen machines, and what a faster machine would allow, including one that's down. For a node that isn't ready it says so and how to check it. The model size can now reach 10 weights per token of text, with up to 50 passes, when there's time for it: on the GTX 1050 Ti, Shakespeare gets ~10.8M weights after 3 hours, about the size of nanoGPT's Shakespeare model. The trainer now keeps the checkpoint with the best validation, so training too long can't make the saved model worse; it says when the last steps were memorising.
- **Train AI: train until it's good enough.** *Stop when → it's good enough* asks the model a list of test prompts at every validation check, using presets or your own, and grades each reply by whether it contains an expected word. Training stops when enough pass, and optionally when validation loss reaches a target, so the step count becomes the maximum. If validation stops improving first, it stops and says what's missing. The live panel shows every test reply with ✓/✗, the pass rate over time, and the verdict. In shared training the lead machine judges, and the rounds end.
- **Train AI: conversations with more than two people.** A guide (pick one voice to learn; the lines before it, with names, are the context; merge split messages; clean and anonymise; why pairing every line with the next is a trap) and a tool. It reads a script or chat export (`NAME: text`, including WhatsApp-style timestamps), lists the speakers, and writes chat pairs for the one you choose.
- **Train AI saved settings, and settings that follow the dataset.** Settings start as the recommendation for your hardware *and* your data. The model is sized for the text that isn't repeated: the check now reports how much is repeated, and a pairs file where every line appears twice counts once. The context fits a typical example. *Learn only the replies* switches on for conversations. Every choice shows its numbers. *Config for hardware and training dataset* fills in the recommended settings; *Save settings preset* keeps named presets on the dashboard; the *Saved presets* menu brings one back from any browser. New *Dropout* setting.

### Fixed

- **Hybrid models get their real context size.** Models like Qwen3-Next keep a KV cache in only every 4th layer; the context planner counted all of them, so it thought a long context needed 4x the memory it does and moved model layers off the graphics card. It now counts only the layers that have a cache, so more of the model stays on the card.
- **Models no longer time out over the Tailscale fallback.** While a node's cluster traffic goes through Tailscale, the network card's checksum offload gave the pod network's packets a wrong checksum: ping worked, but every connection to the model was thrown away. nodeyard now turns that offload off on both machines while the fallback is in use, and back on after it.
- **Controls that didn't reach the server.** Every address, field and job name the pages use is now checked against the server by a test. Found and fixed on the way:
  - **Tune every machine "just until the next restart"** was kept for good, because the choice was sent where the server didn't read it;
  - the place in a video wasn't saved when the page was closed while it played;
  - playlists, music forwarding, settings, deleting an API or a chat, and unloading a chat gave no message when the server refused, so they looked saved;
  - any change that gets no answer from the server now says so.
- **Request bodies the dashboard answers without reading.** Refused or unneeded request bodies (for example no API key, sign-in refused, or signing out) could be left on a kept-open connection, so the next request on it failed or was misread. Behind a proxy such as Tailscale that connection may be shared, so please update. The dashboard now skips what's left of a body, or closes the connection, before it reads another request.
  - bodies sent in chunks (`Transfer-Encoding`) were never read properly and now get 411, and an unclear `Content-Length` gets 400; both close the connection.

- **The API key only counts for the request that carries it.** On a kept-open connection, a request with the key let later browser-session requests on that connection skip the cross-site check. A request that's refused for its size now also closes the connection, so its unread body can't be taken as the next request.
- **Music: a glitch, then the pitch sliding up and back down.** The player sent every song through the browser's Web Audio graph (for the equalizer and the bars). In Zen/Firefox and in the Nodeyard AI app (Safari's engine), that puts a second clock between the decoder and the speakers, and each stall or bit of clock drift was smoothed over by resampling, which you hear as a glitch and a pitch bend:
  - on **EQ: Flat** (the default) the browser now plays the music itself, untouched;
  - the bars listen to a copy of the sound where the browser can make one without touching playback (Chrome, Edge, Brave). In Zen/Firefox and the Nodeyard AI app they move only while an EQ preset is on;
  - picking an EQ preset routes the music through the filters as before, and that lasts until the page reloads (an element can't be un-routed).

- **Train AI: applied settings looked as if they hadn't applied.** The values did go into the Settings card, but:
  - the result now says what the form is set to (the model's name, its size, steps and time, batch, learning rate, data and machines) with **Show the Settings card ↓**, and the toast no longer counts values that were left out;
  - the **Recommended** card, which still showed its own (different) suggestion, now says that Start uses your settings, with their size and time;
  - the Settings card says **set from <file>** (and *, changed since* after a hand edit) instead of *edited, not saved*;
  - the specification's example is labelled as a sample to copy from, not your settings;
  - settings you applied or typed, and the model name, survive a reload. The dashboard reloads itself after every update, which used to put the form back to the recommendation without a word.

- **Train AI: a Gutenberg book could keep part of Project Gutenberg's header.** A `*** START OF … ***` marker that wraps onto a second line (as in some copies of *The Adventures of Sherlock Holmes*) is now removed whole.

- **Train AI: speaker names in chat JSONL taught the model to start replies with a name.** A ChatML or messages file made from a play (*Jul: O, my lord…*, *Nurse: …*) kept its names, so every reply began with one. If at least 10% of a file's replies start with a capitalised name and it has two or more different names (a Shakespeare pairs file has names on only some plays), the trainer now takes the name off the start of every line, in training, the data check, the test prompts and Convert. The check says which names it found. Tokenised data made before this is built again once.
- **Train AI: the file ticks didn't follow a change made for you.** After a merge or a settings file changed which files are ticked, a box you had clicked before could still show its old tick. The ticks now always show what will be trained on.

- **Train AI: one generated chat set drowned out the others.** Trained on Dolly, a Shakespeare set, the starter chat set and TinyStories together, every chat reply was a canned starter answer. The starter set repeats a few hundred answers about 500 times each, so the model learned them by heart and gave them to everything. The trainer now leaves out what only repeats:
  - a conversation identical to an earlier one, in any file;
  - an exchange (question + reply) already seen 3 times;
  - a reply of 24+ characters already seen 3 times, whatever the question.

  Short replies to different questions ("Positive", "4.") stay. The starter set goes from 2.5 MB to 0.94 MB; "trained from scratch on a home cluster" goes from 561 copies to 9. The log says how many were left out per file; `--max-repeats 0` keeps everything.
- **Train AI: validation measured only one file.** It was the last 5% of all the text joined together, so with several files it was the end of the last file only. It is now the last 5% of *every* file. Each run ends with **Validation by file** (in a shared job, about every 5% of it): a file far below the others is being memorised, one far above isn't being learned. Continuing an older model doesn't compare against its old validation figure, which was measured differently.
- **Train AI: ChatML training files.** Records whose text is `<|im_start|>user … <|im_end|>` are turned into User:/Assistant: lines instead of being learned with the markup.
- **Train AI: the learning rate never dropped in shared training.** Each ~2-minute round was a fresh trainer run that checked validation once, so the rule that lowers the rate after 4 checks without improvement never fired. One rule now lasts the whole job, fed by the lead machine's checks, and every machine gets the lowered rate from the next round. The live panel draws the whole job's planned rate as a dashed line and says where it is. A long job's cosine falls very slowly at first: 1.7% into a 128,000-step job it is still 99.9% of the peak, so it read as a flat 4.00e-4.
- **Train AI replies no longer show role markers** ("WhichAssistant: I will…"). Replies are cut at a role marker anywhere, not only after a new line, and a reply that starts with one has it removed. With *learn only the replies*, the markers themselves are no longer graded, so the model stops learning to write them.
- **Train AI training flatlined.** Two causes. (1) The model was too small: the recommender capped it at one weight per 5 tokens (the complete works of Shakespeare got ~120–430K weights and stalled near 1.5–1.6 nats per character). It now allows up to 2 weights per token, adds dropout (0.1–0.2) when data is the limit, and trains for up to 10 passes over the text. On the same data a 2.6M-weight model was already ahead (1.41 vs 1.59 nats per character) by step 1,000. (2) The learning-rate rule cut the rate by 30% whenever validation improved less than 0.2% within 2 checks, which happens on every check late in training, so it fell to ~0. It now waits 4 checks, reacts only to no improvement at all, never goes below 10% of the start, and stays out of the warm-up.
- **Train AI dataset kit.** *Your data* now has ready-made datasets, each with its size, format, source and licence. One click adds *nodeyard starter chat*: about 18,000 original User/Assistant conversations generated on the machine (greetings, sums, counting, spelling, days and months, units, AI terms, nodeyard commands), and every answer is computed. One click downloads *TinyStories* (CDLA-Sharing-1.0), *Dolly 15k* (CC BY-SA 3.0) or seven public-domain novels from Project Gutenberg, with the headers stripped. Downloads stream to disk, falling back to curl when Python lacks root certificates. Also new: a step-by-step guide to making your own dataset; *Anatomy of one training example*, which labels each part (role markers, the person's turn, the reply, new lines, the blank line) and says what it does in training; a check that colours what the model will read, shows records before and after conversion, and estimates big files from a 16 MB sample so the dashboard doesn't run out of memory; and *Save it as … .train.txt*, a copy of exactly what the model reads. Fixed: text starting with `[`, such as `[Illustration]`, was mistaken for JSON. Dolly's `context` field is kept.
- **Train AI trains on the fastest machine, and can share the work.** Training no longer runs inside the dashboard (its service is capped at 768 MB). A training worker runs on each chosen node as a pod (namespace `nodeyard-train`), or as a local process when there's no cluster, and installs PyTorch itself the first time: the CPU build, or the CUDA 12.6 build on NVIDIA nodes. There's no setup button and no `ModuleNotFoundError: torch`. The Train tab lists every machine, fastest first, with why any can't train, and starts the fastest one while the page is open. Machines at least a quarter as fast as the fastest share a job: each trains its own copy for about 2 minutes, then their weights are averaged, weighted by how much text each read. The machines swap weights directly, and each round's steps follow each machine's measured speed. Chat and *Inside the model* run on a worker too. A new lesson, *Training on several machines*, explains the averaging and its network cost with live numbers. The trainer gains `--lr-progress`, an `average` command, and a token cache, so resumed runs and rounds don't tokenize the text again.
- **Train AI page in the dashboard.** Train your own language model from scratch on your own data, and learn how it works. *Learn* has interactive lessons (neurons, BPE tokens, embeddings, attention, layer norm, the loss, backpropagation, AdamW, the learning-rate schedule, counting weights and memory, sampling, and why scale matters), each with its equations, a key to every symbol and live numbers, plus a table of every variable with your values. *Your data* says where to get text and how to format it, uploads TXT, Markdown, JSONL or JSON (chat messages, instructions, prompt/completion, Q&A, ShareGPT, text) and checks it. *Train* reads the hardware, ranks the cluster's machines, and recommends every setting with the formula and numbers behind it; it then runs the trainer with a live loss, learning-rate and gradient chart, stop-and-save, and continue. *Inside the model* runs one real forward and backward pass by hand and shows every value, down to one AdamW update. *Chat* talks to what you trained. "Set up the trainer" installs PyTorch into a private folder.
- **Trainer:** reads JSONL/JSON chat datasets, saves checkpoints (and AdamW's state) as it goes, stops cleanly on Ctrl-C or Stop, keeps the saved shape when continuing, lowers the context on short text instead of crashing, ends chat replies at the end of the turn, and has an `explain` command that prints every intermediate value as JSON.
- **Remote training tab in Nodeyard AI.** The AI section of the app now has Remote training: check the machines, plan placement, and start a job on your tailnet, with the output streamed into the window. The app bundles the job runner, so it needs nothing from the repository.
- **Learning rate lowers itself when validation stalls.** Training checks validation, lowers the rate by 30% after two checks in a row without improvement, and keeps lowering while it stalls. It stops as soon as validation improves, and the learning-rate box moves to match. Applies to the word, byte, and BPE trainers, on the Mac and on remote machines.
- **Remote model training (`nodeyard jobs`).** Train copies of one model in parallel across the machines on your tailnet and keep the one with the lowest validation loss. Each copy goes to the machine with the most free capacity, and a new copy starts as soon as a slot frees up. Uses key-only SSH over Tailscale, with a portable PyTorch trainer for x86_64 and arm64. See [remote training](docs/remote-training.md).
- **Training access for the master.** `sudo nodeyard jobs access setup` adds a second SSH service on the master's Tailscale address: keys only, no passwords, no root, tailnet sources only, and port 22 left alone. `remove` undoes it.
- **The node agent is a C program.** The same answers on the same port, for about 0.3 MB of memory per node
  instead of ~24 MB (a Python interpreter), and no Python image on each node's disk: a static program of about
  120 KB for x86, 64-bit and 32-bit Arm runs from a ConfigMap in busybox. Other CPU types keep the Python agent.
  Rebuild with `share/nodeyard/agent/build.sh`.
- **The model gate is a C program too** (`share/nodeyard/gate/gate.c`): the same rules (no key from your own
  networks, the key from everywhere else, a wait after 12 wrong keys, the Funnel port that always needs it) in
  about 0.15 MB per node instead of ~20 MB. Together with the agent that's about 43 MB less on every node.
- **Processes › Free up memory:** every process over 5 MB that a cluster node doesn't need (desktop, printing,
  Bluetooth, update checkers...), with **Move to swap** (just that process, via `process_madvise`; it comes back by
  itself when used) and **Stop** (its service, optionally kept off at boot, with **Start again**). Kubernetes, the
  AI model, networking, SSH and nodeyard are never offered. **Set up swap** adds zram or a swap file.
- **Tuning › How far to push it:** overclock advice for every machine from how hot it runs under load, whether it
  has throttled and its power supply: Raspberry Pi clock levels, Intel sustained power limits, CPU energy
  preference, platform profile, and NVIDIA and AMD GPU power, each with a one-click recommended setting.
  **Reset all** restores every machine and the AI settings.
- Split models: prompt-cache reuse (`--cache-reuse 256`) and a priority class, so Kubernetes evicts other apps
  before the model when a node runs short of memory. The AI kernel profile also turns off Wi-Fi power saving and
  Energy-Efficient Ethernet on the model's links.

### Changed

- **Faster pages over Tailscale:** page files are kept in memory with an ETag (an unchanged file is a 304 with no
  body) and sent gzip-compressed (the main script drops from about 104 KB to 29 KB); large API answers and the live
  update stream are compressed too, and every open dashboard shares one encoded copy of each update.
- `/api/health` also says how old the cluster data is, for outside uptime monitors (still no sign-in, and nothing
  about the cluster).
- Responses carry a Permissions-Policy (only the microphone, for voice chat) and no longer name the Python version.
- The Music player bar fits phones and mid-size windows, and sits at the bottom on the Desk.
- The keyboard help lists the number-key pages correctly.

### Fixed

- **Hermes/OpenAI model discovery:** the key-protected `/api/v1/models` endpoint now includes the standard OpenAI `object: "list"` and `data` fields for ready chat targets while preserving Nodeyard's inventory response.

- Opening Music could knock the dashboard offline ("Lost contact"): new-song lookups ran up to eight yt-dlp
  processes inside its memory limit. Now two at a time, at low priority, killed first if memory runs out; the
  in-RAM audio cache is 40 MB, and the unit uses MemoryHigh/MemoryMax.
- Lighter Kubernetes no longer changes Go's garbage-collection pace (only a soft memory limit), so k3s isn't slowed.

- **Services page: a monitor for your own services.** Add HTTP(S), TCP and ping checks (with expected status codes,
  a required word on the page, groups and how often to check). Each shows 24 hours of uptime bars, latency, the last
  error and, for HTTPS, days until the certificate expires. History survives restarts. A service that fails twice in
  a row, or a certificate within 14 days of expiry, becomes an alert. **Suggest** offers the cluster's NodePort,
  LoadBalancer and Ingress addresses; **Export** and **Import** back the list up. The Overview gains a Services card
  and the menu shows how many are down. `nodeyard services` lists them in a terminal.
- **Notifications** to your own webhook: ntfy, Discord, Slack/Mattermost, Gotify or plain JSON. An alert is sent once
  it has lasted a minute, a flap that clears and returns within 15 minutes stays quiet, many at once arrive as one
  message, and clearing is announced too. Send a test and see recent deliveries. Optional desktop notifications for
  new critical alerts while a dashboard tab is in the background.
- **Tools page:** ping, DNS lookup, port check, HTTP check (status, redirect, server, certificate) and traceroute, all
  run from the server; **Wake-on-LAN** with saved machines; and **Prometheus metrics** at `/api/v1/metrics` (nodes,
  pods, workloads, alerts and the service monitor; the server API key is the bearer token).
- New alert: a disk that will be full within a day at its current rate.
- **Desk:** a Music player (play/pause, previous/next, seek, shuffle, volume, sleep timer, and songs from your likes,
  library or playlists), a compact AI chat that streams answers while the music keeps playing (stop, copy, and a
  notice when an answer is cut off), Services and System load widgets, and moving widgets with arrows or by dragging
  in Arrange mode. Existing desks get the player and chat once; their layout and data are kept.
- **Music:** lock-screen, media-key and headphone controls; a sleep timer (15, 30 or 60 minutes or the end of the
  song); a working mute button; and keys on Music and Desk (Space play/pause, arrows skip 10 s, Shift+arrows change
  song, m mutes).
- The dashboard can be added to a phone's home screen as an app (icon, name and shortcuts).
- **An update now runs the new dashboard.** `install.sh` and `nodeyard update` replaced the files but left the old
  program running, so the new page called things it didn't have (the Terminal page said "Couldn't list devices").
  Updates now restart a running dashboard, and the dashboard notices when its own program changed on disk and
  restarts on the new version as soon as nothing is in use (a banner offers **Restart now**); the page reloads itself
  onto the new version. Until then the Terminal page still offers the server's own shell.
- The Nodeyard AI app icon is the original blue design again.
- **Answers no longer stop silently half way.** When the model's machine drops out mid-answer (debian-1 has been
  flapping), the dashboard used to end the stream quietly, so half an answer looked finished. Now every layer notices
  (the dashboard's chat and API relays, yardcode, the page) and says so, naming the node that dropped out, with a
  **Continue** button that picks up where it stopped. yardcode never runs a tool call that arrived cut short, and a
  model that goes silent for 3 minutes after it started writing counts as gone instead of hanging for 15.
- **AI page (and others) blank or frozen until reload**: if the first data arrived before a page's script had loaded
  (likely over Tailscale, and the AI page's script is the biggest), drawing failed and live updates never started.
  The dashboard now starts after every script has loaded and always starts live updates.
- Numbered lists in answers showed every item as "1." when the model put blank lines between them.
- **The galaxy wall kept its panels only for a moment**: a few seconds after opening, it switched itself to the
  scene-only layout and its tour flew off the overview, so the panels vanished while it toured. The panels now stay
  up while it tours unless you hide them (H, or Tab › Panels), and the tour can be set to stay on the overview.
- The galaxy screens say "k3s nodes" and "nodes" where the original said Proxmox's "PVE".
- The Mac app's galaxy shows the 2D Universe page (and says why) when the cluster's dashboard is too old for the 3D one.
- **Music player and audio forwarding** (optional, new **Music** page), all streamed by the server so a browser only
  needs the dashboard. Point it at a folder of music on the host and it lists and plays the files, with a persistent
  player bar (play/pause, seek, volume, next/prev) that stays as you move around the dashboard; seeking works over HTTP
  Range, and every served path is checked to be inside that folder. Live audio forwarding (opt-in) captures the host's
  own audio output with ffmpeg and streams it to the browser as live MP3 — pick the capture source; it shows why it's
  unavailable when the host has no ffmpeg or capture device.
- **Music: a graphical folder picker** — Browse the server's folders (with an audio-file count and direct shortcuts to
  `/home/*/Music/soundcloud`) instead of typing a path; `~` resolves against the dashboard's terminal user, even though
  the service runs with `HOME=/tmp`. **Audio forwarding captures automatically** (the default output's monitor), with a
  **Test capture** button and optional source selector. SoundCloud search now uses the public `soundcloud-cli` helper
  installed by [sc-pick](https://github.com/Codemanhtmlpythoncss/sc-pick); Music-page likes stay in the dashboard and
  do not touch a SoundCloud account. To download tracks on the Mac, use sc-pick, which now calls the local `sdownload`
  command instead of invoking yt-dlp directly.
- **Settings → Update everything**: one button updates nodeyard (dashboard + its dependencies), sc-pick, and the
  audio/download tools (ffmpeg, PulseAudio, yt-dlp), then restarts the dashboard — run on the server via a detached
  unit (watch with `journalctl -u nodeyard-update -f`).
- **More API presets**: Jellyfin, Ollama, Home Assistant, Grafana and Immich join SearXNG — each fills the fields so
  you only add the URL and key.
- **APIs: one-click setups** — SearXNG / blank-search / blank-REST presets fill the fiddly fields so you only enter the
  base URL. The Mac app shows the **APIs** and **Music** pages too (Manage → AI → APIs, Manage → Media → Music).
- **Register your own self-hosted APIs** (new **APIs** page in the dashboard). Add search engines (SearXNG, Whoogle,
  your own) and plain REST endpoints; the dashboard calls them for you (so a client only needs the dashboard) and the
  AI chat gets one tool per API. You set the exact base URL, and that host is the only one ever contacted — the model
  only supplies the query and parameters, so this is not an open web proxy. Secrets stay on the server. The Mac app
  picks up the same APIs as chat tools (a per-chat "Self-hosted APIs" toggle, on by default).
- **The AI can ask you a multiple-choice question (Mac app).** A new `ask_user` tool lets the model put a question
  with 2–5 options in front of you before it continues, instead of guessing. A polished card appears above the
  message box: tap an option (or tick several when it allows multiple), or pick "Something else…" to type your own
  answer, and your choice is handed back to the model.
- **Run code from the Mac app.** Python, Bash and JavaScript blocks in an answer now have a **Run** button that runs
  the code in the dashboard's sandbox (as the terminal user, 30-second cap) and shows the output and exit code inline.
  When the code reads input, an **Input** box appears to type the stdin first. (The website chat already had Run; the
  server's runner now also accepts stdin.)
- **Web search works in the Mac app again.** Every successful search failed with "Tool error: The data couldn't be
  read because it isn't in the correct format": the server marks a successful result with an `error` boolean flag, but
  the app decoded that field as a text message, so decoding threw on every good result. The app now reads that field
  leniently (a message when the server sends one, otherwise ignored), so search and page reads return their results.
- **The Mac app no longer shows a cut-off answer as if it finished.** When the model stream ended early with no
  end marker (the model machine dropped out, or the connection closed mid-answer), the app kept the half answer and
  marked it done. It now notices an answer that stopped without finishing and shows a **cut off — Continue** notice
  under it (and flags one that hit the reply-length limit), with a Continue button that carries on from where it
  stopped. (The dashboard already caught cut-offs its relay could see; this covers the case where the stream just ends.)
- **Code in the Mac app's answers is in a copy box now.** The app drew a whole answer as one block of text, so code
  wasn't set apart, and paragraphs and list items ran together ("script:import random"). Answers are now laid out
  properly (paragraphs, headings, bullet and numbered lists, quotes) and each code block is a box with its language,
  **Copy** and **Save…**, scrolling sideways for long lines; a copy button by each answer copies all of it.

### Added

- **The galaxy screens, for k3s** (sidebar › AI galaxy, `/g3/`): a copy of
  [homelab-galaxy-dashboard](https://github.com/NetworkBound/homelab-galaxy-dashboard) (MIT) fed from your cluster
  instead of Proxmox. The **wall** (`/g3/`) shows the network graph in 3D with each node's measured traffic on its link
  and its physical addresses (wired, Wi-Fi; Tailscale on hover), panels and the AI box; **Nexus** (`/g3/nexus`, for a TV)
  shows every node as a galaxy with its pods as stars by category, the problems and a status headline. The two
  screens follow each other's tour. The Mac app shows the wall under Manage and in its own window (Shift-Command-G).
- **Galaxy controls on Tab**: press Tab on any galaxy screen (Esc or a click outside closes it) to switch modes: the
  camera (**Auto tour**, **Overview** to stay on the whole cluster, **Manual** to drive it yourself), the layout (all
  panels, or scene first), the panels on or off, the display mode (Wall, Showcase, Ops, Night, Alert); also which screen,
  full screen, cinema bars, colour grading, privacy and the way back to nodeyard. The choices are remembered.

- **AI galaxy** (sidebar, and Manage in the Mac app): your cluster drawn live as a spiral galaxy. The core is the model:
  it brightens while it works, draws light in while it reads the prompt and streams it out along the arms at its real
  writing speed. The machines are stars orbiting it (brighter with CPU use, red when they drop out), linked to the core
  with flowing light while they run part of the model. Panels show the model, speed, context, the machines and an
  activity log; Full screen turns a spare screen into a rack display (`/?embed=1#galaxy` for a kiosk).
- **Animated backgrounds**: Galaxy, Warp and Constellation, drawn live (sharp at any size, nothing to download, paused
  while the tab is hidden, still for reduced motion), next to the built-in pictures in Settings › Background.

- **Backgrounds**: six built-in ones drawn by the page (Aurora, the default for a new dashboard, Sunset, Ocean, Nebula,
  Forest, Graphite), **video backgrounds** (MP4 or WebM up to 80 MB, uploaded in pieces, streamed in ranges, silent on a
  loop, still for reduced motion) and None, in Settings › Background with blur and darken. Pictures and videos you
  upload stay in a library to pick again (up to 30, 1 GB); delete them with ×. A background from before is kept there.
- **Secure address everywhere on the tailnet**: with `dashboard https on`, browsers opening the plain address (like
  http://TAILSCALE-IP:9092) go to the https:// one automatically; the API, the Mac app, SSH tunnels and `?http=1` stay
  on http://. A banner on http:// pages links there too.

- **Voice chat** (dashboard chat 🎙 or `/talk`, Nodeyard AI for macOS mic button or Shift-Command-T): talk to the model
  like a call. It listens, sends what you said when you pause, reads the answer aloud as it's written, then listens
  again; tap to interrupt, send or end. The Mac uses Apple's speech recognition (on the Mac when it can).
  Read-aloud now picks the most natural voice by itself (Premium, Enhanced, Neural or Google voices; never the robotic
  ones).
- **`nodeyard dashboard https on`**: a secure https:// address for the dashboard on your tailnet (Tailscale Serve,
  your tailnet only), which browsers require before a page may use the microphone. The page offers it when you start
  voice chat on the http:// address.

- **Read aloud** (dashboard chat and Nodeyard AI for macOS): every answer has a 🔊 button, and with reading on
  (🔈 in the chat header, `/read on`, or Settings › Read aloud on the Mac) answers are read sentence by sentence while
  the model writes them. Uses the computer's own voices (pick one and a speed); code, links and formatting are skipped.

- **Terminals on every device** (Terminal page, node details, and Manage › Terminals in the Mac app): a shell on this
  server, on every cluster node and on every Tailscale device, several at once in tabs. Node shells (as your user or
  root) go through a short-lived Kubernetes helper pod, so they work without SSH keys; **Checks** runs read-only
  diagnostics for a node that keeps dropping out (agent errors, out-of-memory, network links, clock, temperature) and
  leaves you in a root shell. Tailscale devices and nodes open over SSH from the server, or straight from the Mac
  (Terminal.app). The Terminal page opens a shell on the server that serves it by itself; the password is asked
  again before terminals open (then not for 10 minutes in the same sign-in), and public access is refused.

- **Plugins** (Settings › Plugins, `/api/plugins`): every tool area with its clients, permissions and a live health
  check; switching one off makes the server refuse its routes and removes its chat skills. **Activity** shows the audit
  log of actions (no request contents or secrets).

- **Device connections** (Nodes › Connections, and the Mac app): every machine's Wi-Fi/LAN and Tailscale address,
  discovered by the node agents and Kubernetes, checked separately, followed across DHCP and Tailscale changes only
  once the new address answers, with failover and per-device manual addresses.

- **Agent Browser** in Nodeyard AI for macOS: a private WebKit window the AI can open, read, click and type in (each
  click and entry approved by you), with console-error capture and snapshots, for interactive sites and website testing.

- **Research Mode** (AI › Research, and `/api/v1/research`): plans searches, reads pages from the server, writes a
  report that cites only what was read, checks every citation, and lists every source with when it was read. Sessions
  run in the background, are saved, can be cancelled, exported as Markdown, or continued in chat. yardcode's
  `/research` uses it when connected to a dashboard (`/research local` keeps the agent's own workflow).
- **Nodeyard AI for macOS** can manage the cluster like the website (Manage, ⌘3) and has an in-app setup guide; see
  `macos/README.md`. `sh scripts/install-macos-ai-app.sh` builds, checks and installs it.

- **Automatic model unloading** (off by default): Models > Automatic model unloading, the Mac app's Settings and
  `GET/POST /api/v1/lifecycle` share one persisted setting (on/off and an idle time from 1 minute to 7 days). The
  split model is unloaded after that much idle time, measured from llama.cpp's `/slots` so direct clients such as
  yardcode count as use; Ollama models get it as their keep-alive. Busy or queued models are never unloaded, no
  model is reloaded by it, and failures are shown and retried with backoff.
- Alerts say when a pod was killed for memory (OOMKilled) and, for model servers, that this reloads the model.

### Fixed

- Ollama models loaded from the dashboard no longer drop back to Ollama's 5-minute timer after a chat (its
  OpenAI endpoint ignores `keep_alive`), which made them unload and reload mid-task.
- A model picked in the dashboard's AI model menu is no longer remembered forever: if another client changes the
  running model first (or 30 minutes pass), the pick is dropped instead of switching the cluster back.
- `nodeyard ai split rm` only says "Deleted" when every Ready node confirmed it, fails when a node couldn't run
  the delete, reports NotReady nodes as "not reached", and the dashboard keeps those nodes' copies listed.
- `nodeyard ai model rm` unloads an Ollama model before deleting it (deleting a loaded model kept its memory in use
  with no way to unload it), treats "not found" as already gone and fails when a node couldn't delete it.
- The split model's readiness check allows 5 s for `/health`, so a busy CPU node no longer flaps NotReady mid-answer.
- Toggles and menus on the dashboard show their saved result immediately instead of waiting for you to click elsewhere.
- Chat with AI skills on (the default) used the split model even when the chat had an Ollama model selected, and failed
  with "No split model is deployed" when none was running. The skills helper now uses the chat's own model.
- What happens when a task finishes (forgetting a deleted model, refreshing the lists) no longer depends on its progress
  window staying open. Closing it early left deleted models in the browser's saved list, where they kept coming back.
- The server now tells every browser which models were deleted, so another tab or client can't bring them back from its
  saved list (except on nodes the delete couldn't reach).
- While the model reads a long prompt, chat shows how far it has got ("Reading the prompt: 1,000 of 4,000 tokens") and
  the time so far, with a hint after 30 s, instead of only dots. A dropped connection says so in plain words.
- Switching models with **Run model** keeps the old model's file unless you tick "Also delete its file"; it used to delete
  it by default. The CLI's `ai split switch` is unchanged (`--keep-old` keeps it).
- Model search results can no longer be replaced by an older, slower search. If an Allow/Deny answer to the AI's skills
  doesn't reach the server, the card comes back instead of leaving the AI waiting.
- The AI page's model list asks every Ollama pod at once, so one that doesn't answer no longer slows every refresh.

### Changed

- The repository now contains only what nodeyard, the dashboard, yardcode and the Nodeyard AI Mac app need: the test
  suites, CI workflows, issue templates, lint and editor settings, contributing and conduct guides, the example config
  and the screenshot and release-tag scripts were removed (they remain in the Git history). `make` keeps the build and
  install targets.

- The installer and `nodeyard update` now use the HTTPS `main` source at a recorded commit, so updates no longer depend on GitHub releases or tags. `--version` remains available for tag-based installs.
- Model storage scans are bounded and include supported nodes even while they are NotReady. The dashboard keeps the last saved inventory during refreshes, retains last-known model locations for unreachable nodes, reports incomplete scans, retries after Kubernetes downloads finish, and shows Ollama downloads in Find models alongside GGUF files.
- **License**: nodeyard and yardcode are now "All rights reserved" instead of MIT. You can read the source and run it on your own machines; copying,
  redistributing, selling, hosting for others and making clones are not allowed without written permission. Copies already received under MIT stay MIT.
- **One server API key** for everything: yardcode, the control API and every model use the same key (dashboard Settings > Server API key, or
  `nodeyard ai key --show|--rotate|--stdin`). A model deployed with its own key now stores it as the server key (and a model deployed without one
  gets the server key), so the dashboard no longer says "refused the key" for a key the model accepts. yardcode now tells apart a wrong key (401),
  a control API that is off (403) and too many tries (429), and checks the key right after `yardcode login`.
- Settings can adopt the running split model's existing API key as the server key. This fixes older installs where yardcode's valid model key and
  the dashboard's control key drifted apart, without rotating the model's key.
- Settings now labels this as **One shared API key** and explains that Ollama is reached through the key-protected dashboard gateway (Ollama
  itself has no native key). Dashboard documentation distinguishes the shared API key from the browser sign-in password.
- Dashboard Settings and the Devices sidebar can restart k3s across the cluster, workers one at a time and the control node last, with a confirmation.
- `sudo nodeyard reboot-cluster` and matching dashboard buttons now perform a complete rolling OS reboot: drain and reboot workers one at a time, verify a new boot ID and Ready state, then reboot the control server last.
- Ollama models explicitly loaded from the dashboard stay loaded until Unload or an Ollama restart. Live updates now share requests and defer redraws during clicks and edits. Brief node outages and recoveries stay amber for a minute; longer NotReady states remain critical.
- Model inventory scans wait for helpers to finish and skip unavailable nodes while retaining their previous locations. The dashboard also saves last-known model locations in the browser and retries incomplete scans with backoff; successful deletes clear saved locations.
- Chat accepts batches of text and image attachments. Browser-side image resizing keeps requests manageable, and PNG/JPEG/WebP/GIF/BMP images reach vision-capable models for OCR; image uploads are not persisted in browser history.
- When the selected model emits reasoning tokens, Chat shows them in an expandable panel as they arrive and keeps the panel available after the answer.
- Chat can choose among every available AI skill automatically (web, research, weather, maths, code and files); `/skills off` returns to manual selection. Code and file changes still ask for permission.
- Settings now save permanent AI chat defaults (including model context length) on the dashboard server; new chats inherit them while existing chats keep their own settings.

### Added

- Native SwiftUI **Nodeyard AI for macOS**: local chat saving, optional server sync, model selection, live replies, attachments, and Keychain-backed server credentials. The shared-key Control API now offers chat-ready targets and streamed chat for the app.
- Nodeyard AI now has a custom gradient network mark in its sidebar and a matching multi-resolution macOS app icon.
- The dashboard now has an iPhone layout with four primary bottom tabs, a keyboard-accessible More sheet for every other section, safe-area
  spacing, larger touch targets, responsive dialogs/tables/cards, and 50 documented navigation, touch, accessibility and layout refinements.
- Live dashboard polling and its event stream pause in a background tab, then reconnect and refresh when the tab is visible again.
- Mac connection settings now detect a model API address accidentally entered instead of the dashboard, automatically correct a saved port-31435 address to the dashboard on port 9092, offer the same one-click fix in Settings, and explain HTTPS/certificate mismatches without bypassing certificate checks.
- Dashboard chat can automatically choose among available AI skills; permanent chat defaults include a default context length.
- Dashboard **Find Models** now starts with an **Already downloaded** section showing saved models, the machines that contain them, and a direct Run/Load/Chat action. Its inventory refreshes while this tab is open.
- Model locations stay visible as **last seen** for up to 30 days when Kubernetes temporarily omits a node during restart; the dashboard merges them back into its persisted disk inventory until that node returns.
- Running dashboard tasks now have a **Cancel** button that stops the nodeyard command and its child processes. The Models tab has **Force stop** to immediately stop split-model servers and pending downloads while keeping saved files and caches.
- Dashboard **Devices sidebar**: per-node temperatures, load, CPU and memory use, sensor readings and short history charts, with the node details one click away.
- yardcode: **type `/` and the commands appear above the prompt** (filter as you type, Up/Down, Tab or Enter), with the input framed
  between two rules and the permission mode, model and context use on the line below. **Shell mode**: `!` on an empty prompt (or
  `/shell`) gives a real shell prompt: your own `$SHELL` with the terminal attached (vim, ssh, top, sudo, Ctrl-C all work), `cd` and
  exported variables carry over, Tab completes files, history is separate, and what a command printed is added to the conversation.
  `!command` runs one line the same way. New **`/reset`** forgets the conversation and starts the model fresh (the old one stays in
  `/resume`). Start-up no longer waits minutes when the server can't be reached: it says so after 4 seconds.
- yardcode: web search and page reading go **through the nodeyard server** (its internet connection, not the computer you type on);
  `/doctor` shows where it runs and `web.via` (`auto`, `server`, `local`) sets it. The Weather tool picks the most likely place and
  lists the others ("Jersey" is the island; add the country for another).
- yardcode chats are shared with the dashboard: they appear in the AI tab's chat list and can be continued there, and `/chats`
  (or `yardcode chats`) continues a dashboard chat in the terminal. `yardcode update` (and `/update`) updates from your server or GitHub.

- yardcode: **`/think live`** (or `--show-thinking`) streams the model's reasoning on screen as it is written; `show` keeps the short
  summary and `hide` removes it. While the model reads a long prompt the screen now says so, with progress and time left (llama.cpp),
  and the prompt is smaller and identical every time, so the model server can reuse what it already read: a context under 12k tokens
  gets 9 essential tools (about 1.3k tokens instead of 3.2k), the date and folder go in the first message, not the system prompt.
- Dashboard chat: **replies are only made into files when you ask for one** ("give me that as a .py file", "make me a zip",
  "download it"). "Write me a script" now stays a normal code block (with its Run button). The chat Settings have a Files menu: only
  when I ask (default), always, or never; `/files ask|always|never` does the same.

- AI tab: **the selected model loads when you send a message**. Picking a model in the AI model menu only selects it; sending
  switches to it, shows the loading progress ("Don't wait" gives up waiting) and sends your message when the model answers. The same
  happens when the running model was unloaded. `/model NAME` picks a downloaded model too.
- `ai gate install` remembers the gate (`ai.gate` in the config), and `ai split deploy` puts it back when it went missing (it
  went with the namespace when the AI namespace was deleted and recreated, which made the model ask for its key on your own network).
- yardcode: on macOS it also trusts the certificates in your keychains, and a web filter that re-signs HTTPS now gets a clear message.

- Dashboard chat **/ commands** (type `/` for a menu): /help, /new, /compact, /model, /models, /unload, /max, /web, /plugins,
  /system, /temp, /run, /fix, /autofix, /retry, /stop, /copy, /export, /context.
- **Run the AI's code**: every python, bash and javascript block has a ▶ Run button (runs on the server as your terminal user, 30 s
  limit, never through public access). The output shows under the block and "Ask the AI to fix it" sends the error back. With
  **Run and fix code automatically** on, the AI's last code block runs after each answer and failures go back to it, up to 3 tries.

- Dashboard chat **plugins** (Chat > Settings > Plugins): the AI can search the web and read pages, look things up on Wikipedia and
  arXiv, get the weather, calculate, keep a task list, run Python (code interpreter) and use files and shell in a work folder. Tool
  cards show in the conversation, and anything that runs code or changes things asks first (Allow / Allow for this chat / Deny); code
  and file plugins run as the terminal user, never root, and never through public access. Built on the same agent as yardcode.

- **yardcode**, a terminal AI agent (like Codex or Claude Code) for your own model API, on macOS and Linux (Python 3.8+, no
  packages): file, shell, Python and web tools (search, fetch, Wikipedia, arXiv, weather; no API keys), permissions with plan and
  accept-edits modes, sessions with `/rewind`, hooks, MCP servers, plugins, sub-agents, `YARDCODE.md` instructions, and automatic
  **context compression**. `--max-tokens none` removes the reply limit. Installs with nodeyard, or alone with
  `yardcode/install.sh` or the single-file `make yardcode`. See [yardcode/README.md](yardcode/README.md).
- **Control API** (`/api/v1` on the dashboard, protected by the server API key from any network): list, load, unload and download
  models remotely (`yardcode models load NAME`, or curl). Key-guessing is rate limited; deleting models and running commands stay
  behind the dashboard password.
- Dashboard chat: **No limit** for the reply length, **context compression** (automatic near the model's context length, or
  Compress now), a **Web search** switch (searches the internet and gives the model the results with sources), and a context meter.
- The model server now gets `--jinja`, so tool calls work with models that support them.

- **Speed-aware split planner**: `ai split plan|deploy` now tries every set
  of nodes, shares layers by speed (capped by free memory), counts a network
  hop per extra node and picks the fastest plan; it prints the estimated
  tokens/s and which nodes it left out. `--nodes auto` is the default;
  `--model auto` picks the biggest quant reaching `--min-speed` (default 10).
  The main node is the one with the most free space on its root partition.
- **Disk care**: `ai split clean [--models]` (free up space: old weight
  caches, abandoned downloads, unused models), `ai split models` (what is on
  every node's disk), `ai split rm FILE`, and `ai disk limit NODE GiB` (nodeyard
  never fills a node past it). Each model gets its own weight-cache folder and
  nodes delete other models' caches when a new model deploys.
- **Parallel downloads**: `ai split download`; one resumable, sha256-checked
  Job per file with progress lines. Deploys reuse a finished download.
- `ai split key --rotate|--stdin` and `ai hf token` (gated models).
- **Dashboard**: Doctor page (checks + one-click fixes), Settings page
  (password, sign out everywhere, server API key, Hugging Face token,
  listen/port/refresh, model gate networks, node agents, disk limits, cluster
  name, theme) and a custom background picture with blur and darken.
  AI > Models has a Downloaded models card with per-file download progress,
  delete buttons (split and Ollama) and Free up space. Downloads and plans no
  longer wait for the single-task lock.

- **Hardware page** (dashboard) and `nodeyard hw bench|show`: CPU model, cores,
  clock range, caches, instruction sets, board, disks (NVMe/SSD/HDD/SD, USB),
  network link speeds and GPUs from the node agents, plus a measured speed
  test per node (memory copy GB/s, CPU score, disk read/write MB/s and IOPS).
  Control-plane nodes skip the disk test (it stalls etcd on an SD card).
- Model downloads show their speed and an ETA (`ai split status` and the
  dashboard). `ai split plan --nodes all` uses every supported node.
- **Themes**: 13 in Settings > Themes (Midnight, Daylight, Nord, Dracula,
  Solarized dark/light, Forest, Sunset, Ocean, Rose, Paper, High contrast).

- **Public access** (`nodeyard public on|off|status`, Settings > Public
  access): the dashboard (https://NAME.ts.net:8443) and the model API
  (https://NAME.ts.net:10000/v1) through Tailscale Funnel, reachable from any
  device without Tailscale. The dashboard needs a strong password first;
  internet sign-in failures can't lock you out on your own network; the model
  gate has a loopback-only port where the API key is always required.
- **Terminal page**: a shell on the server in the dashboard (built-in
  terminal emulator), as the user who started the dashboard (never root), only
  over Tailscale/LAN, with the password asked again.
- **Commands page**: every nodeyard command with its help, runnable from the
  dashboard (`nodeyard commands --json` lists them), never through public access.
- **Model loading progress and ETA** (dashboard and `ai split status`): how much
  of each node's share has arrived, how much of the file has been read, time left.
  Download ETA also shows in the Split model card.
- The dashboard warns when a node's cluster network link runs slower than its
  hardware can (a cable or switch problem); the node agent now runs on the
  host network so it sees the real links.

- `dashboard.weak-password` setting (Settings > Sign-in, or `nodeyard config
  set dashboard.weak-password true`): no minimum length or strength for the
  dashboard password, also for `public on`. Off by default; the sign-in
  lockout still applies.
- GPUs: every graphics device on the PCI bus with its real name (NVIDIA's
  driver info, the PCI ID list) and driver; a GPU column on the Hardware page.
- **Model menu** on the dashboard's AI page and `ai split switch`: the menu
  lists exactly the model files downloaded on your nodes; picking one unloads
  the old model, deletes its file and weight caches on every node (unless you
  keep them) and runs the new one. `--model local:FILE.gguf` (or just the file
  name) runs a model already on a node's disk from there: no download, no
  Hugging Face lookup, and that node coordinates.
- **NVIDIA GPUs for models**: `ai gpu setup` (on the machine with the card:
  NVIDIA's container toolkit, also without gpg), `ai gpu enable NODE` (checks
  a container really sees the card, then marks the node with its video
  memory) and `ai gpu status`. The planner gives the main node's GPU the
  fastest share; the main server then runs llama.cpp's Vulkan build, which
  works with older NVIDIA drivers than its CUDA builds. GPU nodes get a node
  agent with NVIDIA's tools, so the dashboard shows GPU use, video memory,
  temperature and power, with charts.
- **Faster model loading** by default: the main server reads the model file
  with direct I/O (big sequential reads, `--load-mode dio`) instead of memory
  mapping, and weight caches are only kept on nodes whose disk is faster than
  gigabit ethernet (`nodeyard hw bench` measures it), never on the main node,
  where the cache fought the main server for the disk the model is on. A
  17.3 GiB model on a laptop hard drive went from about 22 to 7.5 minutes.
  The plan says which nodes have no cache and why. While loading, the GPU's
  share is measured on the card (its video memory in use).
- The Overview's **GPU card** is always there: live use, video memory,
  temperature and power for NVIDIA cards that are set up, otherwise which
  cards were found and that they aren't set up yet.
- **Chat files**: the model is asked to deliver scripts, pages and documents
  as files; each shows as a card to view, copy or download, and several (with
  folders) download as one .zip. Every code block has a Download button too.
  You can attach text files (button, drag and drop, or paste); they are sent
  as `<file>` blocks and kept with the chat. The page warns before sending
  more than the model's context length. "Make files" can be turned off per
  chat in its settings.

### Fixed

- The dashboard's status dot (and so its pulsing ring) was rebuilt on every update, so it kept restarting like a loading circle
  jumping back to the start. It is updated in place now, and the page still refreshes live with no polling.
- Chat: **Stop** works at any time. The page's regular refresh disabled it
  while an answer was coming; now it stays live (also after switching chats
  or pages), and it tells the dashboard to cut the model's request, so
  llama.cpp stops working on it even while it is still reading the prompt
  (a closed tab does the same).
- Split models with a GPU share put it on the wrong device: llama.cpp orders
  its devices RPC servers first and the local GPU last, but the GPU's share
  was listed first, so the GPU and an RPC server got each other's share (a
  4 GiB card was asked for 4.6 GiB and the load failed). The GPU's share is
  now last, and the dashboard labels it "<node> GPU" instead of "?".
- Disk scans (`ai split models`, `clean`, `rm`, the dashboard's Downloaded
  models) running at the same time deleted each other's helper pods, so one of
  them could see no files ("isn't downloaded on any node"). Each scan now has
  its own pods.
- `ai split undeploy` (and Remove on the dashboard) unloads the model first
  and waits until every server pod has gone (forcing any that hang), so no
  model server is left running; Remove can also delete the model's files.

- `ai gate install` hung when the model's Service still held the port as a
  NodePort; the Service now gives the port up before the gate is waited for.
- Changing the agent or gate program now restarts their pods (a checksum in
  the pod template); before, pods kept running the old program.
- The dashboard no longer jolts on every refresh: pages are patched in place,
  so scroll position, focus, typed filters and open menus survive updates.
- Cards were almost transparent, so dark-theme text could land on a light
  surface; every theme now paints its own background and solid cards.
- `ai split clean` said it freed space even when the helper pods were refused
  (the helper namespace was still being deleted); it now reports what the
  disks really freed and fails if a node couldn't be cleaned.
- `ai split deploy` failed with `namespaces "ai-split" not found` (printed
  once per object) after an undeploy: the namespace is now created first.
- The disk check said a 17 GiB model "needs about 129 GiB": it now shows the
  real download size and the kubelet's 10% headroom separately.
- `ai split undeploy --purge` did nothing once the namespace was gone, leaving
  model files and caches behind; it now cleans every node.
- `ai deploy` (Ollama) skips nodes whose root partition can't hold the image
  (`--min-disk-gb`, default 10) instead of failing with "no space left on device".
- The dashboard no longer shows replaced evicted pods as warnings, and the
  "Machines to use" checkboxes in the Run split dialog lined up wrong.

- **Web dashboard**: `nodeyard dashboard start|stop|status|run` and a
  **Web dashboard** entry in the main menu. A polished, read-only page on
  `localhost:9092` (reach it with an SSH tunnel) with total resources and
  usage over time, every node's IP address, load and details, pods with
  live usage and logs (filter, follow, save), workloads, an address book of
  every node/service/ingress/pod IP with copy-ready NodePort addresses,
  storage, AI model status, events, computed alerts, search (Ctrl K),
  keyboard shortcuts, dark/light themes, and a JSON snapshot download. It
  is Python 3 standard library only, loads nothing from the internet,
  refuses to listen anywhere but 127.0.0.1, rejects other `Host` names,
  and runs as a hardened systemd service. `--demo dashboard run` shows a
  simulated cluster. See docs/dashboard.md.
- `nodeyard worker-info` and a menu entry, **What a worker needs to join**
  (on servers): shows the join address and port (6443), this server's k3s
  version, where the join token is (hidden, with an offer to reveal it in
  the menu), every network port that must be open with whether each is
  open on this server's firewall, what the worker machine needs, and the
  exact commands to add it from here over SSH or on the worker itself.
  `--json` output included.
- When a k3s service won't start after `install` or `upgrade`, nodeyard
  now reads its log, shows the lines that matter and names the likely
  cause with a fix (cloud-setup service, memory cgroup, duplicate node
  name, wrong token, server unreachable, port in use, wrong interface,
  clock trouble, missing firewall tools). The k3s installer no longer
  starts the service itself, so a failed start is explained instead of
  ending in "the installer failed".
- `add-node --become auto|sudo|su`: become root on the new machine with
  sudo, or with su and the root password (for machines without sudo).
  Automatic by default.

### Fixed

- `ai split plan` skipped nodes whose metrics reading was `<unknown>` (a
  tab-separated read collapsed empty fields, shifting every column), so the
  largest machines could be left out of the plan. Fields are now separated
  by `|`, and a node without a metrics reading is asked for its free
  memory through its own kubelet.
- `add-node` skipped installing nodeyard on a machine that already had the
  same version number ("already installed; nothing to do"), so a leftover
  copy from an earlier attempt kept running, without any later fixes. It
  now always installs the server's exact copy.
- A worker whose first start fails (for example because the cluster still
  lists the node under its old address) is no longer reported as failed
  while systemd is still retrying it: nodeyard waits up to 90 seconds for
  the retry. The failure explanation now shows the decisive log lines
  first, no longer mistakes ordinary cgroup log lines for a missing memory
  cgroup, and recognises "failed to find interface with specified node ip".
- SSH host keys in `add-node`: a saved key is now checked against the key the
  machine presents *now*. A changed key (for example after a reinstall) is
  explained with the old and new fingerprints and needs a deliberate yes;
  an out-of-date key in your own `~/.ssh/known_hosts` is ignored instead of
  being copied back in; a new machine's fingerprint is confirmed by pressing
  Enter. `--yes` no longer skips this at a terminal, so the menu wizard now
  works for machines it hasn't seen (without a terminal, pass `--host-key`).
  `--dry-run` never blocks on it, and login failures get a plain next step
  instead of "check the user name and password".
- `remove-node` now clears the join password k3s stored for the node, so the
  same name can be added again (a reinstalled machine was refused as a
  "duplicate hostname"), and skips the drain for a node that is not Ready.
- The menu header named the default route's interface (e.g. wlan0) next to
  an address that is on another (eth0).
- `add-node` left root-owned files behind in `/tmp` on the new machine
  ("Permission denied" while cleaning up), because it unpacked as root but
  cleaned up as the SSH user. Everything now runs as root in one step in
  its own directory, which removes itself.
- `add-node` now checks that the `--interface` you gave exists on the new
  machine before installing anything, and lists the ones it has.

## [0.1.0] - 2026-10-06

The foundation release. nodeyard is the successor to the single-file
`k3s-manager` 3.2.0 script, rebuilt as a modular tool. Every k3s-manager
command still works (`k3s-manager` is installed as an alias), with the
changes listed under "Changed".

### Added

- **One command, many front ends.** Every action is a `nodeyard` command
  with `--help`, `--yes`, `--dry-run` and `--json`. The interactive menu
  and its guided wizards only ever run those commands.
- **Interactive menu** with a status header (host, address, role, cluster
  health), guided wizards with back/cancel, a summary of exactly what will
  change before anything does, and a first-run quick-start that detects the
  machine and recommends a setup. Uses gum, whiptail or dialog when
  available and plain prompts otherwise; respects `NO_COLOR`.
- **Change journal and undo.** Every system file nodeyard writes is backed
  up first and recorded. `nodeyard changes` lists them and `nodeyard undo`
  reverts one change, the last change, or everything a feature did.
- **`--dry-run` everywhere**, printing each file diff and command instead
  of making changes; with `--json` it returns the plan as data.
- **One cluster config file** (`/etc/nodeyard/cluster.conf`, an INI format
  readable by plain bash) with `config show|get|set|unset|edit|validate|
  export|import|drift`. Validation explains each problem with its line
  number, and checks duplicate addresses, overlapping IP ranges and more.
- **Runtime detection** of distribution, package manager, init system,
  architecture, Raspberry Pi model, boot disk (SD card, eMMC, NVMe, USB),
  network backend (NetworkManager, netplan, systemd-networkd, ifupdown,
  dhcpcd, wicked) and firewall: `nodeyard detect`.
- **Dependency checks** that offer to install what's missing before work
  starts (`nodeyard deps`), and checksum-verified downloads of pinned
  third-party tools (`share/nodeyard/versions.lock`).
- **`doctor` rebuilt**: each check reports ok/warning/problem with a plain
  explanation; problems can be fixed one by one or all at once with
  `--fix`, and every fix can be undone. New checks for required tools,
  config validity and SD-card servers. `--json` and `--strict` added.
- **Demo mode** (`nodeyard --demo`): the whole tool runs against a
  simulated four-node cluster, changing nothing on the computer.
- **Logging with secret redaction**: join tokens, passwords, API keys and
  bearer tokens never reach the log file or the screen.
- **Secrets store** (`/etc/nodeyard/secrets`, root-only) and
  `nodeyard secrets list`.
- **Self-update from GitHub releases** (`nodeyard update`), verifying the
  release checksum and showing the changelog before installing.
- `install.sh` (one-line installer) and `uninstall.sh`; bash and zsh
  completion; bats test suite; multi-distro container test harness; CI and
  release workflows.

### Changed

- The join token is no longer printed by `nodeyard token` unless you add
  `--reveal`, and is never put on a command line: use `--token-file` or
  `--token-stdin` (`--token` still works but warns).
- `install`, `upgrade`, `stop`, `remove-node`, `uninstall` and other
  changing commands now ask for confirmation; scripts should pass `--yes`.
  Without a terminal and without `--yes` they stop with exit code 10.
- `uninstall` asks what to remove; `uninstall k3s` does what
  k3s-manager's `uninstall` did, and `uninstall everything` also reverts
  every recorded change and removes nodeyard.
- `add-node` verifies the other machine's SSH host key (you confirm its
  fingerprint, or pass `--host-key`) instead of accepting it silently.
- The distro is detected automatically instead of asking every time.
- Per-node settings moved from `/etc/k3s-manager/config.env` to the
  cluster config.

### Fixed

- `--dry-run` no longer writes kernel-module, sysctl and config files.
- `upgrade` on a worker no longer reinstalls it as a server (the k3s
  installer is now given the node's existing settings).
- `kubeconfig` no longer writes the admin kubeconfig to a predictable
  file in `/tmp`.
- An external datastore password is passed through k3s's root-only
  environment file instead of the world-readable service file.
- The watchdog no longer counts an HTTP 401 from a healthy API server as
  "unreachable", and installing it twice no longer duplicates settings.

### Security

- Secrets are redacted from logs, `--dry-run` output and JSON plans.
- Join tokens are stored with mode 0600 and passed to k3s by file.
- SSH host keys are verified on first connection.

[Unreleased]: https://github.com/Codemanhtmlpythoncss/nodeyard/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Codemanhtmlpythoncss/nodeyard/releases/tag/v0.1.0
