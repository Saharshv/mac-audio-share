import Foundation
import NIOConcurrencyHelpers
import NIOCore
import NIOHTTP1
import NIOPosix
import NIOWebSocket

/// A device that is listening.
public struct ConnectedDevice: Identifiable, Equatable, Sendable {
    public let id: Int
    public var name: String
    public var address: String
    /// "playing", "waiting" or "" before the first report.
    public var state: String
    /// Difference between where playback is and where it should be, as the device sees it.
    public var syncErrorMs: Double?
}

/// Serves the receiver page and streams audio to every paired device.
public final class StreamServer: @unchecked Sendable {
    private struct State {
        var clients: [Int: ClientHandler] = [:]
        var nextID = 1
        var code: String
    }

    private let state: NIOLockedValueBox<State>
    private let group = MultiThreadedEventLoopGroup(numberOfThreads: 2)
    private var channel: Channel?

    public init(code: String) { state = NIOLockedValueBox(State(code: code)) }

    /// Listens on the first free port in the range and returns it.
    public func start(host: String = "0.0.0.0", ports: ClosedRange<Int> = 8730...8739) throws -> Int {
        let bootstrap = ServerBootstrap(group: group)
            .serverChannelOption(ChannelOptions.socketOption(.so_reuseaddr), value: 1)
            .childChannelOption(ChannelOptions.tcpOption(.tcp_nodelay), value: 1)
            // About 2 s of audio. Beyond that a device is too far behind and packets are dropped.
            .childChannelOption(ChannelOptions.writeBufferWaterMark, value: .init(low: 64 << 10, high: 384 << 10))
            .childChannelInitializer { [self] channel in
                let page = PageHandler()
                let upgrader = NIOWebSocketServerUpgrader(
                    maxFrameSize: 1 << 14,
                    shouldUpgrade: { channel, head in
                        channel.eventLoop.makeSucceededFuture(head.uri == "/ws" ? HTTPHeaders() : nil)
                    },
                    upgradePipelineHandler: { channel, _ in
                        channel.pipeline.addHandler(ClientHandler(server: self, channel: channel))
                    })
                return channel.eventLoop.makeCompletedFuture {
                    let pipeline = channel.pipeline.syncOperations
                    try pipeline.addHandler(IdleStateHandler(readTimeout: .seconds(30)))
                    try pipeline.addHandler(CloseWhenIdle())
                    try pipeline.configureHTTPServerPipeline(withServerUpgrade: (
                        upgraders: [upgrader],
                        completionHandler: { _ in channel.pipeline.removeHandler(page, promise: nil) }
                    ))
                    try pipeline.addHandler(page)
                }
            }
        var lastError: Error = ChannelError.connectPending
        for port in ports {
            do {
                channel = try bootstrap.bind(host: host, port: port).wait()
                return port
            } catch { lastError = error }
        }
        throw lastError
    }

    public func stop() {
        try? channel?.close().wait()
        try? group.syncShutdownGracefully()
    }

    public var devices: [ConnectedDevice] {
        state.withLockedValue { $0.clients.values.map(\.device) }.sorted { $0.id < $1.id }
    }

    /// Changes the pairing code and disconnects everyone using the old one.
    public func setCode(_ code: String) {
        let old = state.withLockedValue { s in
            s.code = code
            return Array(s.clients.values)
        }
        for c in old { c.deny() }
    }

    func broadcast(_ packet: ByteBuffer) {
        for c in state.withLockedValue({ Array($0.clients.values) }) { c.send(packet) }
    }

    fileprivate func admit(_ client: ClientHandler, code: String) -> Int? {
        state.withLockedValue { s in
            guard PairingCode.matches(code, s.code) else { return nil }
            let id = s.nextID
            s.nextID += 1
            s.clients[id] = client
            return id
        }
    }

    fileprivate func remove(_ id: Int) {
        state.withLockedValue { _ = $0.clients.removeValue(forKey: id) }
    }
}

private final class CloseWhenIdle: ChannelInboundHandler {
    typealias InboundIn = NIOAny
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is IdleStateHandler.IdleStateEvent {
            context.close(promise: nil)
        } else {
            context.fireUserInboundEventTriggered(event)
        }
    }
}

/// Serves the three static files that make up the receiver.
private final class PageHandler: ChannelInboundHandler, RemovableChannelHandler, @unchecked Sendable {
    typealias InboundIn = HTTPServerRequestPart
    typealias OutboundOut = HTTPServerResponsePart

    private static let files: [String: (type: String, body: [UInt8])] = [
        "/": ("text/html; charset=utf-8", PackageResources.index_html),
        "/i18n.js": ("text/javascript; charset=utf-8", PackageResources.i18n_js),
        "/receiver.js": ("text/javascript; charset=utf-8", PackageResources.receiver_js),
        "/keepawake.mp4": ("video/mp4", PackageResources.keepawake_mp4),
    ]
    private var request: HTTPRequestHead?

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        switch unwrapInboundIn(data) {
        case .head(let head): request = head
        case .body: break
        case .end:
            if let request { respond(to: request, context: context) }
            request = nil
        }
    }

    private func respond(to request: HTTPRequestHead, context: ChannelHandlerContext) {
        let path = String(request.uri.prefix { $0 != "?" })
        var status = HTTPResponseStatus.ok
        var headers = HTTPHeaders([("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff")])
        var body: ArraySlice<UInt8> = []
        if request.method != .GET && request.method != .HEAD {
            status = .methodNotAllowed
        } else if let file = Self.files[path] {
            headers.add(name: "Content-Type", value: file.type)
            headers.add(name: "Accept-Ranges", value: "bytes")
            body = file.body[...]
            // Safari only plays video from servers that honour range requests.
            if let range = request.headers.first(name: "Range").flatMap({ Self.parse(range: $0, size: file.body.count) }) {
                status = .partialContent
                headers.add(name: "Content-Range", value: "bytes \(range.lowerBound)-\(range.upperBound)/\(file.body.count)")
                body = file.body[range]
            }
        } else {
            status = .notFound
        }
        headers.add(name: "Content-Length", value: String(body.count))
        if !request.isKeepAlive { headers.add(name: "Connection", value: "close") }
        context.write(wrapOutboundOut(.head(.init(version: request.version, status: status, headers: headers))), promise: nil)
        if request.method != .HEAD {
            context.write(wrapOutboundOut(.body(.byteBuffer(context.channel.allocator.buffer(bytes: body)))), promise: nil)
        }
        let channel = context.channel
        let done = context.writeAndFlush(wrapOutboundOut(.end(nil)))
        if !request.isKeepAlive { done.whenComplete { _ in channel.close(promise: nil) } }
    }

    /// Handles "bytes=a-b", "bytes=a-" and "bytes=-n".
    static func parse(range: String, size: Int) -> ClosedRange<Int>? {
        guard range.hasPrefix("bytes=") else { return nil }
        let parts = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let a = Int(parts[0]), b = Int(parts[1])
        if let a, a >= 0, a < size {
            let end = min(b ?? size - 1, size - 1)
            return end >= a ? a...end : nil
        }
        if parts[0].isEmpty, let b, b > 0 { return max(0, size - b)...(size - 1) }
        return nil
    }
}

/// One WebSocket connection. Clock pings are answered at once; audio only flows after pairing.
private final class ClientHandler: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = WebSocketFrame
    typealias OutboundOut = WebSocketFrame

    private struct Message: Decodable {
        var type: String
        var t0: Double?
        var code: String?
        var name: String?
        var state: String?
        var syncMs: Double?
    }

    private unowned let server: StreamServer
    private let channel: Channel
    private var id: Int?
    private let info: NIOLockedValueBox<ConnectedDevice>

    var device: ConnectedDevice { info.withLockedValue { $0 } }

    init(server: StreamServer, channel: Channel) {
        self.server = server
        self.channel = channel
        info = NIOLockedValueBox(ConnectedDevice(
            id: 0, name: "Device", address: channel.remoteAddress?.ipAddress ?? "", state: "", syncErrorMs: nil))
    }

    func handlerAdded(context: ChannelHandlerContext) {
        // Don't let strangers hold connections open.
        context.eventLoop.scheduleTask(in: .seconds(10)) { [weak self] in
            if let self, self.id == nil { self.channel.close(promise: nil) }
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        if let id { server.remove(id) }
        context.fireChannelInactive()
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        context.close(promise: nil)
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let frame = unwrapInboundIn(data)
        switch frame.opcode {
        case .text where frame.fin:
            let received = SharedClock.nowMs()
            var payload = frame.unmaskedData
            guard let bytes = payload.readBytes(length: payload.readableBytes),
                  let message = try? JSONDecoder().decode(Message.self, from: Data(bytes)) else { return }
            handle(message, received: received)
        case .ping:
            context.writeAndFlush(wrapOutboundOut(WebSocketFrame(fin: true, opcode: .pong, data: frame.unmaskedData)), promise: nil)
        case .connectionClose:
            context.close(promise: nil)
        default:
            break
        }
    }

    private func handle(_ message: Message, received: Double) {
        switch message.type {
        case "hello" where id == nil:
            guard let newID = server.admit(self, code: message.code ?? "") else { return deny() }
            id = newID
            let name = String((message.name ?? "").prefix(60))
            info.withLockedValue {
                $0 = ConnectedDevice(id: newID, name: name.isEmpty ? "Device" : name, address: $0.address, state: "", syncErrorMs: nil)
            }
            send(text: #"{"type":"welcome"}"#)
        case "ping" where id != nil:
            guard let t0 = message.t0, t0.isFinite else { return }
            send(text: #"{"type":"pong","t0":\#(t0),"t1":\#(received),"t2":\#(SharedClock.nowMs())}"#)
        case "status" where id != nil:
            info.withLockedValue {
                $0.state = String((message.state ?? "").prefix(20))
                $0.syncErrorMs = message.syncMs
            }
        default:
            break
        }
    }

    func deny() {
        send(text: #"{"type":"denied"}"#)
        channel.eventLoop.execute { self.channel.close(promise: nil) }
    }

    private func send(text: String) {
        channel.writeAndFlush(WebSocketFrame(fin: true, opcode: .text, data: ByteBuffer(string: text)), promise: nil)
    }

    func send(_ packet: ByteBuffer) {
        guard channel.isWritable else { return }
        channel.writeAndFlush(WebSocketFrame(fin: true, opcode: .binary, data: packet), promise: nil)
    }
}
