import AppKit
import Foundation
import SwiftUI

/// The sections of the website this app mirrors (the website's own sidebar order), plus the setup guide.
enum ManageSection: String, CaseIterable, Identifiable {
    case overview, galaxy, nodes, pods, workloads, network, storage, hardware, models, research, plugins, apis, remoteTraining, music, events, alerts, doctor, terminals, tasks, guide
    var id: String { rawValue }
    var title: String {
        switch self {
        case .overview: "Overview"
        case .galaxy: "AI galaxy"
        case .nodes: "Nodes"
        case .pods: "Pods"
        case .workloads: "Workloads"
        case .network: "Network"
        case .storage: "Storage"
        case .hardware: "Hardware"
        case .models: "AI models"
        case .research: "Research"
        case .plugins: "Plugins"
        case .apis: "APIs"
        case .remoteTraining: "Remote training"
        case .music: "Music"
        case .events: "Events"
        case .alerts: "Alerts"
        case .doctor: "Doctor"
        case .terminals: "Terminals"
        case .tasks: "Tasks"
        case .guide: "Setup guide"
        }
    }
    var icon: String {
        switch self {
        case .overview: "square.grid.2x2"
        case .galaxy: "atom"
        case .nodes: "server.rack"
        case .pods: "shippingbox"
        case .workloads: "square.stack.3d.up"
        case .network: "network"
        case .storage: "externaldrive"
        case .hardware: "cpu"
        case .models: "sparkles"
        case .research: "doc.text.magnifyingglass"
        case .plugins: "puzzlepiece.extension"
        case .apis: "chevron.left.forwardslash.chevron.right"
        case .remoteTraining: "point.3.connected.trianglepath.dotted"
        case .music: "music.note.list"
        case .events: "list.bullet.rectangle"
        case .alerts: "exclamationmark.triangle"
        case .doctor: "stethoscope"
        case .terminals: "terminal"
        case .tasks: "checklist"
        case .guide: "book"
        }
    }
}

/// A nodeyard command started from this app, followed until it ends.
struct TrackedJob: Identifiable, Equatable {
    var id: String
    var title: String
    var status = "running"
    var lines: [String] = []
    var next = 0
    var started = Date()
    var cancelable = false
    var rc: Int?
}

@MainActor
final class ManagementState: ObservableObject {
    @Published var section: ManageSection = .overview
    @Published var snapshot: JSON?
    @Published var updated: Date?
    @Published var error: String?
    @Published var authEnabled = true
    @Published var signedIn = false
    @Published var signingIn = false
    @Published var disk: JSON?
    @Published var ollama: JSON?
    @Published var lifecycle: JSON?
    @Published var lifecycleError: String?
    @Published var lifecycleSaving = false
    @Published var doctor: JSON?
    @Published var doctorLoading = false
    @Published var jobs: [TrackedJob] = []
    @Published var shownJobID: String?
    @Published var info: String?
    @Published var savedPassword: Bool
    @Published var connections: [JSON] = []
    @Published var testingConnection: String?
    @Published var termTargets: JSON?
    @Published var termError: String?

    private var client: ManagementClient
    private var pollTask: Task<Void, Never>?
    private var jobTasks: [String: Task<Void, Never>] = [:]
    private var refreshing = false

    init(address: String, apiKey: String) {
        let password = KeychainStore.readDashboardPassword()
        savedPassword = !password.isEmpty
        client = ManagementClient(baseAddress: address, apiKey: apiKey, password: password)
    }

    func reconnect(address: String, apiKey: String) {
        let password = client.password
        client = ManagementClient(baseAddress: address, apiKey: apiKey, password: password)
        signedIn = false
        snapshot = nil
        Task { await refresh() }
    }

    // MARK: sign-in

    func signIn(password: String, remember: Bool) async {
        signingIn = true
        defer { signingIn = false }
        do {
            try await client.signIn(password: password)
            client.password = password
            if remember {
                try? KeychainStore.writeDashboardPassword(password)
                savedPassword = true
            }
            signedIn = true
            error = nil
            await refresh()
        } catch {
            signedIn = false
            self.error = error.localizedDescription
        }
    }

    func signOut(forget: Bool) async {
        await client.signOut()
        if forget {
            try? KeychainStore.writeDashboardPassword("")
            client.password = ""
            savedPassword = false
        }
        signedIn = false
        snapshot = nil
    }

    // MARK: data

    /// Polls while the management window is visible: the cluster every 5 s, models less often.
    func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            var round = 0
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh(models: round % 3 == 0)
                round += 1
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    func stopPolling() { pollTask?.cancel(); pollTask = nil }

    func refresh(models: Bool = true) async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            let auth = try await client.authStatus()
            authEnabled = auth.enabled
            if auth.enabled && !auth.signedIn && client.password.isEmpty {
                signedIn = false
                error = ManagementError.signInNeeded.localizedDescription
            } else {
                snapshot = try await client.state()
                updated = Date()
                signedIn = true
                error = nil
                if models { await refreshModels(scan: false) }
            }
        } catch {
            self.error = error.localizedDescription
            if case ManagementError.signInNeeded = error { signedIn = false }
        }
        await refreshLifecycle()
    }

    func refreshModels(scan: Bool) async {
        guard signedIn || !authEnabled else { return }
        do { disk = try await client.diskModels(refresh: scan) } catch { info = "Model storage: \(error.localizedDescription)" }
        do { ollama = try await client.ollama() } catch { ollama = nil }
    }

    func refreshLifecycle() async {
        do { lifecycle = try await client.lifecycle(); lifecycleError = nil }
        catch { lifecycleError = error.localizedDescription }
    }

    /// Saves automatic unloading on the server (the one place the website and this app read it from).
    func saveLifecycle(enabled: Bool? = nil, idleSeconds: Int? = nil) async {
        lifecycleSaving = true
        defer { lifecycleSaving = false }
        do {
            let reply = try await client.setLifecycle(enabled: enabled, idleSeconds: idleSeconds)
            lifecycle = reply["view"].isNull ? lifecycle : reply["view"]
            lifecycleError = nil
            info = "Automatic unloading saved on the server."
        } catch {
            lifecycleError = error.localizedDescription
            await refreshLifecycle()          // show what the server really has, not the value that failed
        }
    }

    /// Each device's Wi-Fi/LAN and Tailscale connection (the same records as the website's Nodes page).
    func refreshConnections() async {
        do { connections = try await client.connections()["devices"].array } catch { /* older dashboard: no connection monitoring */ }
    }

    func testConnection(_ id: String) async {
        testingConnection = id
        defer { testingConnection = nil }
        do { _ = try await client.testConnection(id); await refreshConnections() } catch { self.error = error.localizedDescription }
    }

    func updateConnection(_ id: String, _ settings: [String: Any]) async {
        do { _ = try await client.updateConnection(id, settings); info = "Connection settings saved and tested."; await refreshConnections() }
        catch { self.error = error.localizedDescription }
    }

    // MARK: research (the server's Research Mode, with the API key)

    @Published var researchSessions: [JSON] = []
    @Published var researchCurrent: JSON?
    @Published var researchStarting = false
    @Published var pluginList: [JSON] = []
    private var researchPoll: Task<Void, Never>?

    func refreshResearch() async {
        do { researchSessions = try await client.researchList()["sessions"].array } catch { /* older dashboard */ }
    }

    func openResearch(_ id: String) {
        researchPoll?.cancel()
        researchPoll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                do {
                    let s = try await self.client.research(id)
                    self.researchCurrent = s
                    if ["done", "failed", "cancelled"].contains(s["status"].text) { await self.refreshResearch(); return }
                } catch { self.error = error.localizedDescription; return }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    func startResearch(question: String, target: String, depth: String) async {
        researchStarting = true
        defer { researchStarting = false }
        do {
            let id = try await client.startResearch(question: question, target: target, depth: depth)
            researchCurrent = nil
            openResearch(id)
            await refreshResearch()
        } catch { self.error = error.localizedDescription }
    }

    func cancelResearch() async {
        guard let id = researchCurrent?["id"].string else { return }
        do { try await client.cancelResearch(id) } catch { self.error = error.localizedDescription }
    }

    func refreshTerminals() async {
        do { termTargets = try await client.termTargets(); termError = nil } catch { termError = error.localizedDescription }
    }

    /// A page of the website without its sidebar (e.g. "galaxy"), signed in as this app's session.
    func websitePage(_ fragment: String) -> (URL, [HTTPCookie])? {
        guard let url = try? client.pageURL(query: [URLQueryItem(name: "embed", value: "1")], fragment: fragment) else { return nil }
        return (url, client.sessionCookies())
    }

    /// Does the cluster's dashboard serve the 3D galaxy screens yet? Only a "not found" answer (a server older than
    /// them sends a plain-text 404) says no; a sign-in or network problem still tries the 3D page.
    func hasGalaxyWall() async -> Bool {
        do { _ = try await client.call("GET", "/g3/api/config"); return true }
        catch ManagementError.badReply { return false }
        catch ManagementError.http(let status, _) where status == 404 { return false }
        catch { return true }
    }

    /// Another page of the dashboard (e.g. "/g3/", the 3D galaxy wall), signed in as this app's session.
    func websitePath(_ path: String) -> (URL, [HTTPCookie])? {
        guard let url = try? client.pagePath(path) else { return nil }
        return (url, client.sessionCookies())
    }

    /// The website's Terminal page for one device, without its sidebar, signed in as this app's session.
    func terminalPage(target: String, method: String) -> (URL, [HTTPCookie])? {
        let query = [URLQueryItem(name: "embed", value: "1"), URLQueryItem(name: "term", value: target), URLQueryItem(name: "method", value: method)]
        guard let url = try? client.pageURL(query: query, fragment: "terminal") else { return nil }
        return (url, client.sessionCookies())
    }

    func refreshPlugins() async {
        do { pluginList = try await client.plugins()["plugins"].array } catch { self.error = error.localizedDescription }
    }

    func loadDoctor(fresh: Bool) async {
        doctorLoading = true
        defer { doctorLoading = false }
        do { doctor = try await client.doctor(fresh: fresh)["doctor"] } catch { self.error = error.localizedDescription }
    }

    func logs(namespace: String, pod: String, container: String = "") async -> String {
        do { return try await client.logs(namespace: namespace, pod: pod, container: container) }
        catch { return "Couldn't read the logs: \(error.localizedDescription)" }
    }

    func setOllama(pod: String, model: String, load: Bool) async {
        do {
            try await client.ollamaLoad(pod: pod, model: model, load: load)
            info = load ? "Loaded \(model)." : "Unloaded \(model)."
        } catch { self.error = error.localizedDescription }
        await refreshModels(scan: false)
        await refreshLifecycle()
    }

    // MARK: tasks

    var busyJob: TrackedJob? { jobs.first { $0.status == "running" } }

    /// Starts a dashboard action (the same allow-list the website uses) and follows it.
    func run(_ action: String, params: [String: Any] = [:], title: String, then: (@MainActor (TrackedJob) -> Void)? = nil) async {
        do {
            let id: String
            do {
                id = try await client.run(action, params: params)
            } catch ManagementError.http(409, let message) where message.contains("answering another chat") {
                // Another chat (e.g. Hermes) is mid-answer on this model: ask before cutting it off.
                let alert = NSAlert()
                alert.messageText = "The model is answering another chat"
                alert.informativeText = "Switch anyway? That answer will be cut off."
                alert.addButton(withTitle: "Switch anyway")
                alert.addButton(withTitle: "Cancel")
                guard alert.runModal() == .alertFirstButtonReturn else { return }
                var forced = params
                forced["force"] = true
                id = try await client.run(action, params: forced)
            }
            jobs.insert(TrackedJob(id: id, title: title), at: 0)
            if jobs.count > 30 { jobs.removeLast(jobs.count - 30) }
            shownJobID = id
            follow(id, then: then)
        } catch { self.error = error.localizedDescription }
    }

    private func follow(_ id: String, then: (@MainActor (TrackedJob) -> Void)?) {
        jobTasks[id]?.cancel()
        jobTasks[id] = Task { [weak self] in
            var misses = 0
            while !Task.isCancelled {
                guard let self else { return }
                guard let index = self.jobs.firstIndex(where: { $0.id == id }) else { return }
                do {
                    let view = try await self.client.job(id, since: self.jobs[index].next)
                    misses = 0
                    guard let i = self.jobs.firstIndex(where: { $0.id == id }) else { return }
                    self.jobs[i].lines += view["lines"].array.map(\.text)
                    if self.jobs[i].lines.count > 2000 { self.jobs[i].lines.removeFirst(self.jobs[i].lines.count - 2000) }
                    self.jobs[i].next = view["next"].int ?? self.jobs[i].next
                    self.jobs[i].title = view["title"].string ?? self.jobs[i].title
                    self.jobs[i].status = view["status"].string ?? "failed"
                    self.jobs[i].cancelable = view["cancelable"].bool ?? false
                    self.jobs[i].rc = view["rc"].int
                    if self.jobs[i].status != "running" {
                        let finished = self.jobs[i]
                        then?(finished)
                        await self.refresh(models: true)
                        self.jobTasks[id] = nil
                        return
                    }
                } catch {
                    misses += 1
                    if misses > 20 {
                        if let i = self.jobs.firstIndex(where: { $0.id == id }) { self.jobs[i].status = "unknown"; self.jobs[i].lines.append("Lost track of this task: \(error.localizedDescription)") }
                        return
                    }
                }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }

    func cancel(_ job: TrackedJob) async {
        do { try await client.cancelJob(job.id); info = "Stopping \(job.title)…" } catch { self.error = error.localizedDescription }
    }

    // MARK: derived data

    var state: JSON { snapshot?["state"] ?? .null }
    var totals: JSON { snapshot?["totals"] ?? .null }
    var alerts: [JSON] { snapshot?["alerts"].array ?? [] }
    var nodes: [JSON] { state["nodes"].array }
    var pods: [JSON] { state["pods"].array }
    var workloads: [JSON] { state["workloads"].array }
    var events: [JSON] { state["events"].array }
    var services: [JSON] { state["services"].array }
    var volumes: [JSON] { state["volumes"].array }
    var split: JSON { state["ai"]["split"] }
    var isDemo: Bool { snapshot?["mode"].string == "demo" }
}
