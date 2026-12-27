package moe.mai.preview.node;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.Charset;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * App 内置的本地 HTTP 服务，一个端口同时干三件事（对齐 Termux 时代 8777 + 8780 的职责）：
 *
 *   GET  /                           → assets/worker.html
 *   GET  /worker.html                → assets/worker.html
 *   GET  /encoder-worker.js          → assets/encoder-worker.js
 *   GET  /render-bundle.js           → assets/render-bundle.js
 *   GET  /vendor_mp4_muxer.mjs       → assets/vendor_mp4_muxer.mjs
 *   GET  /answer.wav                 → assets/answer.wav（正解音/打点音）
 *   GET  /audio/<id>.mp3?src=…       → 同源代理远端音轨（绕 CORS），本地缓存
 *   GET  /charts/<id>.txt            → 本地缓存，没有就去 adxdls 拉 maidata.txt 并缓存
 *   POST /save?name=&chart_id=&diff= → MP4 落盘（编码 Worker 直接打过来）
 *   GET  /healthz                    → 自检
 *
 * B50 渲染（fork/phone/b50-web/CONTRACT.md 第 5 节，全部在同源 8777 下）：
 *   GET  /b50/<path>                 → assets/web/b50/<path>（b50-worker.js、skins/**、assets/sensor.webp、sfx/*.wav）
 *   GET  /b50/chart/<id>.txt?src=…   → 代理 lxns/b50-cdn 的谱面文本，缓存 filesDir/b50cache/chart/
 *   GET  /b50/cover/<id>.png?src=…   → 代理 lxns/b50-cdn 的曲绘，缓存 filesDir/b50cache/cover/
 *   GET  /audio/<lxnsMusicId>.mp3?src=… → 复用 serveAudio，额外放行 assets2.lxns.net / b50-cdn.bakapiano.com
 *
 * 之所以把落盘也放进同一个端口：编码 Worker 里 save 参数写 http://127.0.0.1:8777/save 即可，
 * 不用再单独起 8780，页面里也没有跨端口请求，少一整类坑。
 */
public class LocalServer {
    private static final String TAG = "MaiNode.Local";
    private static final Charset UTF8 = Charset.forName("UTF-8");

    /** 渲染页与静态资源端口（对应 Termux 时代的 render_server.py）。 */
    public static final int PORT_PAGE = 8777;
    /** 落盘端口（对应 save_server.py）。服务器下发的 save= 默认就是 8780，所以必须照着听。 */
    public static final int PORT_SAVE = 8780;
    public static final int PORT = PORT_PAGE;

    private static final String CHART_MIRROR = "https://adxdls.saop.cc/adxcs/";
    /** 服务器端 build_render_url() 里 save 默认值就是 8780，这里统一改写成本机 8777。 */
    private static final String[] ASSET_FILES = {
            "worker.html", "encoder-worker.js", "render-bundle.js", "vendor_mp4_muxer.mjs", "answer.wav"
    };

    /**
     * 音轨代理只放这几个域名（与 Termux 版 render_server.py 的 AUDIO_ALLOW_HOSTS 一致）。
     * src 由服务器随任务下发，服务器有 catalog.json 才知道每首歌的音轨在哪个分片目录，
     * 手机自己猜不出来，所以必须代理而不是本地找。
     */
    private static final String[] AUDIO_ALLOW_HOSTS = {
            "astrodx-charts.saop.cc", "adxdls.saop.cc",
            // B50 曲目：/audio/<lxnsMusicId>.mp3?src=https://assets2.lxns.net/maimai/music/<id>.mp3
            // 及其 b50-cdn 回退。旧谱面任务的两个分片站白名单保持原样。
            "assets2.lxns.net", "assets.lxns.net", "b50-cdn.bakapiano.com"
    };
    /**
     * B50 的 /b50/chart、/b50/cover 代理白名单：只放行 lxns / b50-cdn 的资产域名
     * （http/https 由 b50UrlAllowed 校验），防止 src 被当成任意 URL 代理（SSRF）。
     */
    private static final String[] B50_ALLOW_HOSTS = {
            "assets2.lxns.net", "assets.lxns.net", "b50-cdn.bakapiano.com"
    };
    private static final int B50_CHART_MIN_BYTES = 16;
    private static final int B50_COVER_MIN_BYTES = 512;
    private static final String AUDIO_UA =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36";
    private static final int AUDIO_TRIES = 3;
    private static final int AUDIO_MIN_BYTES = 4096;
    /** 曲绘小于这个字节数就当是残图，重新拉。 */
    private static final int COVER_MIN_BYTES = 8192;

    private final Context app;
    private final java.util.List<ServerSocket> servers = new java.util.ArrayList<>();
    private volatile boolean running = false;
    private final ExecutorService pool = Executors.newFixedThreadPool(6);
    private final AtomicInteger served = new AtomicInteger();
    private final AtomicInteger saved = new AtomicInteger();
    private volatile String lastError = "";
    private volatile String lastSavedName = "";

    public LocalServer(Context c) {
        this.app = c.getApplicationContext();
    }

    public boolean isRunning() {
        return running;
    }

    public int servedCount() {
        return served.get();
    }

    public int savedCount() {
        return saved.get();
    }

    public String lastError() {
        return lastError;
    }

    public String lastSavedName() {
        return lastSavedName;
    }

    public void start() throws IOException {
        if (running) {
            return;
        }
        running = true;
        bind(PORT_PAGE);
        bind(PORT_SAVE);
        Log.i(TAG, "本地服务已启动 127.0.0.1:" + PORT_PAGE + " (页面) / " + PORT_SAVE + " (落盘)");
    }

    private void bind(int port) throws IOException {
        ServerSocket ss = new ServerSocket();
        ss.setReuseAddress(true);
        ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 64);
        servers.add(ss);
        Thread t = new Thread(() -> acceptLoop(ss, port), "mai-local-" + port);
        t.setDaemon(true);
        t.start();
    }

    public void stop() {
        running = false;
        for (ServerSocket ss : servers) {
            try {
                ss.close();
            } catch (IOException ignored) {
            }
        }
        servers.clear();
        pool.shutdownNow();
    }

    private void acceptLoop(ServerSocket server, int port) {
        while (running) {
            try {
                final Socket s = server.accept();
                final int localPort = port;
                pool.execute(() -> handle(s, localPort));
            } catch (IOException e) {
                if (running) {
                    lastError = "accept: " + e.getMessage();
                }
                break;
            }
        }
    }

    private void handle(Socket s, int localPort) {
        try {
            s.setSoTimeout(120000);
            InputStream in = new BufferedInputStream(s.getInputStream(), 65536);
            OutputStream out = s.getOutputStream();

            String head = readHead(in);
            if (head == null) {
                return;
            }
            String[] lines = head.split("\r\n");
            String[] first = lines[0].split(" ");
            if (first.length < 2) {
                writeText(s, out, 400, "bad request");
                return;
            }
            String method = first[0].toUpperCase(Locale.ROOT);
            String target = first[1];
            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c > 0) {
                    headers.put(lines[i].substring(0, c).trim().toLowerCase(Locale.ROOT), lines[i].substring(c + 1).trim());
                }
            }

            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }
            Map<String, String> params = parseQuery(query);

            if (method.equals("OPTIONS")) {
                // 8777(页面源) → 8780(/save) 是跨源，且 encoder-worker 用 Content-Type: video/mp4 上传，
                // 浏览器一定先发预检。这里必须同时给出 Origin / Methods / Headers，否则预检失败，
                // 表现就是「编码跑到 100% 但 not_saved」。
                writeEmpty(s, out, 204,
                        "Access-Control-Allow-Methods", "GET,POST,OPTIONS",
                        "Access-Control-Allow-Headers", "Content-Type,X-Chart-Id,X-Diff,X-Request-Id",
                        "Access-Control-Max-Age", "86400");
                return;
            }

            if (path.equals("/healthz")) {
                String body = "{\"ok\":true,\"service\":\"mai_preview_local\",\"port\":" + PORT
                        + ",\"served\":" + served.get() + ",\"saved\":" + saved.get()
                        + ",\"last_saved\":\"" + esc(lastSavedName) + "\",\"last_error\":\"" + esc(lastError) + "\"}";
                writeText(s, out, 200, body);
                return;
            }

            if (path.equals("/save") && method.equals("POST")) {
                handleSave(s, out, in, headers, params, query);
                return;
            }

            if (method.equals("GET")) {
                if (path.equals("/") || path.equals("/worker.html")) {
                    serveAsset(s, out, "worker.html", "text/html; charset=utf-8");
                    return;
                }
                if (path.equals("/encoder-worker.js")) {
                    serveAsset(s, out, "encoder-worker.js", "application/javascript; charset=utf-8");
                    return;
                }
                if (path.equals("/render-bundle.js")) {
                    serveAsset(s, out, "render-bundle.js", "application/javascript; charset=utf-8");
                    return;
                }
                if (path.equals("/vendor_mp4_muxer.mjs")) {
                    serveAsset(s, out, "vendor_mp4_muxer.mjs", "application/javascript; charset=utf-8");
                    return;
                }
                if (path.equals("/answer.wav")) {
                    // 正解音（打点音）。encoder-worker.js 里 fetch('answer.wav')，
                    // 相对本文件目录 → 落在 /answer.wav。缺了它成片不致命，
                    // 但所有打点音都会消失（worker 里只 post 一条 note 继续编码）。
                    serveAsset(s, out, "answer.wav", "audio/wav");
                    return;
                }
                if (path.equals("/b50") || path.startsWith("/b50/")) {
                    handleB50Get(s, out, path, params);
                    return;
                }
                if (path.startsWith("/audio/")) {
                    serveAudio(s, out, path.substring("/audio/".length()), params.get("src"));
                    return;
                }
                if (path.startsWith("/charts/")) {
                    String rest = path.substring("/charts/".length());
                    if (rest.endsWith("/bg.png")) {
                        // 曲绘封面：分片目录只有服务器知道（catalog.media.cover_url），
                        // 所以 src 由服务器随任务下发，和音轨走同一套白名单代理。
                        serveCover(s, out, rest, params.get("src"));
                    } else {
                        serveChart(s, out, rest);
                    }
                    return;
                }
            }

            writeText(s, out, 404, "{\"ok\":false,\"error\":\"not found\",\"path\":\"" + esc(path) + "\"}");
        } catch (Exception e) {
            lastError = "handle: " + e;
            Log.w(TAG, "请求处理异常", e);
        } finally {
            try {
                s.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void serveAsset(Socket s, OutputStream out, String name, String mime) {
        try {
            AssetManager am = app.getAssets();
            InputStream is = am.open("web/" + name);
            byte[] data = readAll(is);
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: " + mime + "\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "asset " + name + ": " + e.getMessage();
            writeText(s, out, 404, "{\"ok\":false,\"error\":\"asset missing\",\"name\":\"" + name + "\"}");
        }
    }

    private void serveChart(Socket s, OutputStream out, String rest) {
        // rest 形如 11879.txt 或 11879/maidata.txt
        String id = rest;
        int slash = id.indexOf('/');
        if (slash > 0) {
            id = id.substring(0, slash);
        }
        if (id.endsWith(".txt")) {
            id = id.substring(0, id.length() - 4);
        }
        if (!id.matches("[0-9]{1,12}")) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad chart id\"}");
            return;
        }
        try {
            File cache = new File(StorageUtil.chartCacheDir(app), id + ".txt");
            byte[] data;
            if (cache.isFile() && cache.length() > 64) {
                data = readAll(new java.io.FileInputStream(cache));
            } else {
                data = downloadChart(id);
                if (data == null) {
                    writeText(s, out, 404, "{\"ok\":false,\"error\":\"chart not found\",\"id\":\"" + id + "\"}");
                    return;
                }
                try (FileOutputStream fo = new FileOutputStream(cache)) {
                    fo.write(data);
                }
            }
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "chart " + id + ": " + e.getMessage();
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    /**
     * GET /audio/&lt;id&gt;.mp3?src=&lt;远端地址&gt;
     *
     * 为什么需要这个代理：worker.html 主线程用 decodeAudioData 解音轨，只能同源取；
     * 音轨真身在 astrodx-charts/adxdls 这些分片站上（服务器按 catalog.json 下发 url），
     * 直接 fetch 会被 CORS 挡掉。Termux 时代这活是 render_server.py 干的，
     * APK 里必须自己实现一份，否则新版 worker 拿不到音轨 → 成片无声。
     *
     * 缓存策略：成功后落 getFilesDir()/audio/&lt;id&gt;.mp3，同一首只拉一次；
     * 网络抖动重试 3 次（超时逐次放宽），4xx 视为永久失败不重试。
     */
    private void serveAudio(Socket s, OutputStream out, String rest, String src) {
        String id = rest;
        int slash = id.indexOf('/');
        if (slash > 0) {
            id = id.substring(0, slash);
        }
        if (id.endsWith(".mp3")) {
            id = id.substring(0, id.length() - 4);
        }
        if (!id.matches("[0-9]{1,12}")) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad audio id\"}");
            return;
        }
        try {
            // B50 的曲目按 lxnsMusicId 取音轨，和旧谱面任务的 chart_id 可能撞号，
            // 且曲库来自 lxns/b50-cdn（不是分片站）。给 B50 单独一个缓存子目录
            // audio/b50/b50-<id>.mp3：旧任务的缓存命名与命中逻辑完全不动，互不污染。
            String srcHost = hostOfUrl(src);
            boolean b50Src = containsHost(B50_ALLOW_HOSTS, srcHost);
            File cacheDir = StorageUtil.audioCacheDir(app);
            File cache;
            if (b50Src) {
                File b50Dir = new File(cacheDir, "b50");
                if (!b50Dir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    b50Dir.mkdirs();
                }
                cache = new File(b50Dir, "b50-" + id + ".mp3");
            } else {
                cache = new File(cacheDir, id + ".mp3");
            }
            byte[] data = null;
            if (cache.isFile() && cache.length() >= AUDIO_MIN_BYTES) {
                data = readAll(new java.io.FileInputStream(cache));
            }
            if (data == null) {
                if (src == null || src.isEmpty()) {
                    writeText(s, out, 400, "{\"ok\":false,\"error\":\"need src\"}");
                    return;
                }
                if (!audioUrlAllowed(src)) {
                    Log.w(TAG, "拒绝非白名单音轨地址 " + id + " :: " + src);
                    writeText(s, out, 403, "{\"ok\":false,\"error\":\"src not allowed\"}");
                    return;
                }
                data = fetchRemoteAudio(id, src);
                if (data == null) {
                    writeText(s, out, 404, "{\"ok\":false,\"error\":\"audio not found\",\"id\":\"" + id + "\"}");
                    return;
                }
                try (FileOutputStream fo = new FileOutputStream(cache)) {
                    fo.write(data);
                } catch (IOException e) {
                    Log.w(TAG, "音轨落盘失败（不影响本次返回）: " + e);
                }
            }
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "audio " + id + ": " + e.getMessage();
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    private static boolean audioUrlAllowed(String url) {
        try {
            java.net.URL u = new java.net.URL(url);
            String scheme = u.getProtocol();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            String host = u.getHost();
            if (host == null) {
                return false;
            }
            host = host.toLowerCase(Locale.ROOT);
            for (String allow : AUDIO_ALLOW_HOSTS) {
                if (allow.equals(host)) {
                    return true;
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    /** 拉音轨：4xx 直接放弃，超时/5xx 重试 3 次（超时 30s / 60s / 90s 递增）。 */
    private byte[] fetchRemoteAudio(String id, String src) {
        for (int attempt = 1; attempt <= AUDIO_TRIES; attempt++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(src).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000 * attempt);
                c.setRequestProperty("User-Agent", AUDIO_UA);
                applyB50Referer(c, src);
                // 分片站会 302 到真实的 CDN，HttpURLConnection 默认就跟，不用手动处理
                int code = c.getResponseCode();
                if (code == 200) {
                    byte[] b = readAll(c.getInputStream());
                    if (b.length >= AUDIO_MIN_BYTES) {
                        Log.i(TAG, "音轨 " + id + " 已拉取 " + (b.length / 1048576) + "MB");
                        return b;
                    }
                    Log.w(TAG, "音轨 " + id + " 内容过小（" + b.length + " 字节），视为失败");
                } else if (code >= 400 && code < 500) {
                    Log.w(TAG, "音轨 " + id + " 远端 " + code + "，永久失败不再重试");
                    return null;
                } else {
                    Log.w(TAG, "音轨 " + id + " 第 " + attempt + " 次失败 HTTP " + code);
                }
            } catch (Exception e) {
                Log.w(TAG, "音轨 " + id + " 第 " + attempt + " 次失败: " + e);
            } finally {
                if (c != null) {
                    c.disconnect();
                }
            }
            if (attempt < AUDIO_TRIES) {
                try {
                    Thread.sleep(2000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
        lastError = "audio " + id + " 重试 " + AUDIO_TRIES + " 次仍失败";
        return null;
    }

    // ---------- B50 渲染：/b50/* 静态资源 + 谱面/曲绘代理缓存 ----------

    /**
     * GET /b50/<path>                 → assets/web/b50/<path>
     * GET /b50/chart/<id>.txt?src=…   → 代理谱面文本并缓存
     * GET /b50/cover/<id>.png?src=…   → 代理曲绘并缓存
     */
    private void handleB50Get(Socket s, OutputStream out, String path, Map<String, String> params) {
        String rest = path.startsWith("/b50/") ? path.substring("/b50/".length()) : "";
        if (rest.startsWith("chart/")) {
            serveB50Chart(s, out, rest.substring("chart/".length()), params.get("src"));
            return;
        }
        if (rest.startsWith("cover/")) {
            serveB50Cover(s, out, rest.substring("cover/".length()), params.get("src"));
            return;
        }
        serveB50Asset(s, out, rest);
    }

    /** /b50/ 静态资源：限制在 assets/web/b50 内（拒绝 .. 越界、反斜杠、空路径），按扩展名给 MIME。 */
    private void serveB50Asset(Socket s, OutputStream out, String rawRel) {
        String rel = normalizeB50Path(rawRel);
        if (rel == null) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad b50 path\"}");
            return;
        }
        String mime = mimeFor(rel);
        try {
            AssetManager am = app.getAssets();
            InputStream is = am.open("web/b50/" + rel);
            byte[] data = readAll(is);
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: " + mime + "\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "b50 asset " + rel + ": " + e.getMessage();
            writeText(s, out, 404, "{\"ok\":false,\"error\":\"b50 asset missing\",\"name\":\"" + esc(rel) + "\"}");
        }
    }

    /** URL 路径百分号解码 + 归一化（. 丢弃，.. 出栈；出到根外则拒绝）。 */
    private static String normalizeB50Path(String raw) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        String decoded;
        try {
            // URLDecoder 会把 '+' 当空格；路径里的 '+' 是字面量，先保护成 %2B。
            decoded = URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8");
        } catch (Exception e) {
            return null;
        }
        if (decoded.indexOf('\\') >= 0 || decoded.indexOf('\0') >= 0) {
            return null;
        }
        String[] parts = decoded.split("/", -1);
        java.util.ArrayList<String> stack = new java.util.ArrayList<>();
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part)) {
                continue;
            }
            if ("..".equals(part)) {
                if (stack.isEmpty()) {
                    return null;
                }
                stack.remove(stack.size() - 1);
                continue;
            }
            stack.add(part);
        }
        if (stack.isEmpty()) {
            return null;
        }
        StringBuilder sb = new StringBuilder();
        for (String part : stack) {
            if (sb.length() > 0) {
                sb.append('/');
            }
            sb.append(part);
        }
        return sb.toString();
    }

    private static String extensionOf(String name) {
        int dot = name.lastIndexOf('.');
        if (dot < 0 || dot == name.length() - 1) {
            return "";
        }
        return name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    private static String mimeFor(String name) {
        String ext = extensionOf(name);
        switch (ext) {
            case "html":
            case "htm":
                return "text/html; charset=utf-8";
            case "js":
            case "mjs":
                return "application/javascript; charset=utf-8";
            case "json":
                return "application/json; charset=utf-8";
            case "css":
                return "text/css; charset=utf-8";
            case "txt":
                return "text/plain; charset=utf-8";
            case "svg":
                return "image/svg+xml";
            case "png":
                return "image/png";
            case "jpg":
            case "jpeg":
                return "image/jpeg";
            case "webp":
                return "image/webp";
            case "gif":
                return "image/gif";
            case "ico":
                return "image/x-icon";
            case "wav":
                return "audio/wav";
            case "mp3":
                return "audio/mpeg";
            case "m4a":
            case "aac":
                return "audio/mp4";
            case "mp4":
                return "video/mp4";
            case "woff":
                return "font/woff";
            case "woff2":
                return "font/woff2";
            case "ttf":
                return "font/ttf";
            case "otf":
                return "font/otf";
            default:
                return "application/octet-stream";
        }
    }

    private File b50CacheDir(String kind) {
        File d = new File(new File(app.getFilesDir(), "b50cache"), kind);
        if (!d.exists()) {
            //noinspection ResultOfMethodCallIgnored
            d.mkdirs();
        }
        return d;
    }

    /** GET /b50/chart/<id>.txt?src=…：代理谱面文本，成功后缓存到 filesDir/b50cache/chart/。 */
    private void serveB50Chart(Socket s, OutputStream out, String rest, String src) {
        String id = rest;
        if (id.endsWith(".txt")) {
            id = id.substring(0, id.length() - 4);
        }
        if (!id.matches("[0-9]{1,12}")) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad b50 chart id\"}");
            return;
        }
        try {
            File cache = new File(b50CacheDir("chart"), id + ".txt");
            byte[] data = null;
            if (cache.isFile() && cache.length() >= B50_CHART_MIN_BYTES) {
                data = readAll(new java.io.FileInputStream(cache));
            }
            if (data == null) {
                if (src == null || src.isEmpty()) {
                    writeText(s, out, 400, "{\"ok\":false,\"error\":\"need src\"}");
                    return;
                }
                if (!b50UrlAllowed(src)) {
                    Log.w(TAG, "拒绝非白名单 B50 谱面地址 " + id + " :: " + src);
                    writeText(s, out, 403, "{\"ok\":false,\"error\":\"src not allowed\"}");
                    return;
                }
                data = fetchB50Remote("chart", id, src, B50_CHART_MIN_BYTES);
                if (data == null) {
                    writeText(s, out, 404, "{\"ok\":false,\"error\":\"b50 chart not found\",\"id\":\"" + id + "\"}");
                    return;
                }
                try (FileOutputStream fo = new FileOutputStream(cache)) {
                    fo.write(data);
                } catch (IOException e) {
                    Log.w(TAG, "B50 谱面缓存落盘失败（不影响本次返回）: " + e);
                }
            }
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "b50 chart " + id + ": " + e.getMessage();
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    /** GET /b50/cover/<id>.png?src=…：代理曲绘，成功后缓存到 filesDir/b50cache/cover/。 */
    private void serveB50Cover(Socket s, OutputStream out, String rest, String src) {
        String id = rest;
        if (id.endsWith(".png")) {
            id = id.substring(0, id.length() - 4);
        }
        if (!id.matches("[0-9]{1,12}")) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad b50 cover id\"}");
            return;
        }
        try {
            File cache = new File(b50CacheDir("cover"), id + ".png");
            byte[] data = null;
            if (cache.isFile() && cache.length() >= B50_COVER_MIN_BYTES) {
                data = readAll(new java.io.FileInputStream(cache));
            }
            if (data == null) {
                if (src == null || src.isEmpty()) {
                    writeText(s, out, 400, "{\"ok\":false,\"error\":\"need src\"}");
                    return;
                }
                if (!b50UrlAllowed(src)) {
                    Log.w(TAG, "拒绝非白名单 B50 曲绘地址 " + id + " :: " + src);
                    writeText(s, out, 403, "{\"ok\":false,\"error\":\"src not allowed\"}");
                    return;
                }
                data = fetchB50Remote("cover", id, src, B50_COVER_MIN_BYTES);
                if (data == null) {
                    writeText(s, out, 404, "{\"ok\":false,\"error\":\"b50 cover not found\",\"id\":\"" + id + "\"}");
                    return;
                }
                try (FileOutputStream fo = new FileOutputStream(cache)) {
                    fo.write(data);
                } catch (IOException e) {
                    Log.w(TAG, "B50 曲绘缓存落盘失败（不影响本次返回）: " + e);
                }
            }
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "b50 cover " + id + ": " + e.getMessage();
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    /** 拉 B50 远端资产：4xx 永久失败，网络错误/5xx 重试 3 次（读超时 30s * 尝试次数）。 */
    private byte[] fetchB50Remote(String kind, String id, String url, int minBytes) {
        for (int attempt = 1; attempt <= AUDIO_TRIES; attempt++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000 * attempt);
                c.setRequestProperty("User-Agent", AUDIO_UA);
                c.setRequestProperty("Accept", "*/*");
                applyB50Referer(c, url);
                int code = c.getResponseCode();
                if (code == 200) {
                    byte[] b = readAll(c.getInputStream());
                    if (b.length >= minBytes) {
                        Log.i(TAG, "B50 " + kind + " " + id + " 已拉取 " + b.length + "B");
                        return b;
                    }
                    Log.w(TAG, "B50 " + kind + " " + id + " 内容过小（" + b.length + " 字节），视为失败");
                } else if (code >= 400 && code < 500) {
                    Log.w(TAG, "B50 " + kind + " " + id + " 远端 " + code + "，永久失败不再重试");
                    return null;
                } else {
                    Log.w(TAG, "B50 " + kind + " " + id + " 第 " + attempt + " 次失败 HTTP " + code);
                }
            } catch (Exception e) {
                Log.w(TAG, "B50 " + kind + " " + id + " 第 " + attempt + " 次失败: " + e);
            } finally {
                if (c != null) {
                    c.disconnect();
                }
            }
            if (attempt < AUDIO_TRIES) {
                try {
                    Thread.sleep(2000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
        lastError = "b50 " + kind + " " + id + " 重试 " + AUDIO_TRIES + " 次仍失败";
        return null;
    }

    private static String hostOfUrl(String url) {
        if (url == null || url.isEmpty()) {
            return "";
        }
        try {
            String host = new java.net.URL(url).getHost();
            return host == null ? "" : host.toLowerCase(Locale.ROOT);
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean containsHost(String[] hosts, String host) {
        if (host == null || host.isEmpty()) {
            return false;
        }
        for (String allow : hosts) {
            if (allow.equals(host)) {
                return true;
            }
        }
        return false;
    }

    /** B50 的 src 校验：只允许 http/https 且主机在 lxns/b50-cdn 白名单内。 */
    private static boolean b50UrlAllowed(String url) {
        try {
            java.net.URL u = new java.net.URL(url);
            String scheme = u.getProtocol();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            String host = u.getHost();
            if (host == null) {
                return false;
            }
            return containsHost(B50_ALLOW_HOSTS, host.toLowerCase(Locale.ROOT));
        } catch (Exception e) {
            return false;
        }
    }

    /** b50-cdn 可能校验 Referer；非该域名的请求不加，保持原有代理行为不变。 */
    private static void applyB50Referer(HttpURLConnection c, String url) {
        String host = hostOfUrl(url);
        if ("b50-cdn.bakapiano.com".equals(host)) {
            c.setRequestProperty("Referer", "https://b50.bakapiano.com/");
        }
    }

    /**
     * GET /charts/<id>/bg.png?src=<远端地址>
     *
     * 为什么要服务器下发地址：曲绘和音轨一样按分片目录存放
     * （catalog 里 media.cover_url = https://astrodx-charts.saop.cc/<dir>/<id>/bg.png），
     * <dir> 只有服务器上的 catalog.json 知道，手机无从推断。
     *
     * 没有 src 时还试一次镜像站 CHART_MIRROR + id + "/bg.png"（实测该路径普遍 404，
     * 留着只为兼容老服务器不传 bg 参数的情况）——都拿不到就 404，
     * encoder-worker 那边会静默回退成黑底，不影响成片。
     */
    private void serveCover(Socket s, OutputStream out, String rest, String src) {
        String id = rest;
        int slash = id.indexOf('/');
        if (slash > 0) {
            id = id.substring(0, slash);
        }
        if (!id.matches("[0-9]{1,12}")) {
            writeText(s, out, 400, "{\"ok\":false,\"error\":\"bad cover id\"}");
            return;
        }
        try {
            File cache = new File(StorageUtil.coverCacheDir(app), id + ".png");
            byte[] data = null;
            if (cache.isFile() && cache.length() >= COVER_MIN_BYTES) {
                data = readAll(new java.io.FileInputStream(cache));
            }
            if (data == null) {
                String url = src;
                if (url == null || url.isEmpty()) {
                    url = CHART_MIRROR + id + "/bg.png";
                }
                if (!audioUrlAllowed(url)) {
                    Log.w(TAG, "拒绝非白名单曲绘地址 " + id + " :: " + url);
                    writeText(s, out, 403, "{\"ok\":false,\"error\":\"src not allowed\"}");
                    return;
                }
                data = fetchRemoteCover(id, url);
                if (data == null) {
                    writeText(s, out, 404, "{\"ok\":false,\"error\":\"cover not found\",\"id\":\"" + id + "\"}");
                    return;
                }
                try (FileOutputStream fo = new FileOutputStream(cache)) {
                    fo.write(data);
                } catch (IOException e) {
                    Log.w(TAG, "曲绘落盘失败（不影响本次返回）: " + e);
                }
            }
            served.incrementAndGet();
            String h = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " + data.length
                    + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(data);
            out.flush();
        } catch (Exception e) {
            lastError = "cover " + id + ": " + e.getMessage();
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    /** 拉曲绘，重试策略与 fetchRemoteAudio 一致（4xx 视为永久失败）。 */
    private byte[] fetchRemoteCover(String id, String url) {
        for (int attempt = 1; attempt <= AUDIO_TRIES; attempt++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000 * attempt);
                c.setRequestProperty("User-Agent", AUDIO_UA);
                int code = c.getResponseCode();
                if (code == 200) {
                    byte[] b = readAll(c.getInputStream());
                    if (b.length >= COVER_MIN_BYTES) {
                        Log.i(TAG, "曲绘 " + id + " 已拉取 " + (b.length / 1024) + "KB");
                        return b;
                    }
                    Log.w(TAG, "曲绘 " + id + " 内容过小（" + b.length + " 字节），视为失败");
                } else if (code >= 400 && code < 500) {
                    Log.w(TAG, "曲绘 " + id + " 远端 " + code + "，永久失败不再重试");
                    return null;
                } else {
                    Log.w(TAG, "曲绘 " + id + " 第 " + attempt + " 次失败 HTTP " + code);
                }
            } catch (Exception e) {
                Log.w(TAG, "曲绘 " + id + " 第 " + attempt + " 次失败: " + e);
            } finally {
                if (c != null) {
                    c.disconnect();
                }
            }
            if (attempt < AUDIO_TRIES) {
                try {
                    Thread.sleep(2000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
        lastError = "cover " + id + " 重试 " + AUDIO_TRIES + " 次仍失败";
        return null;
    }

    private byte[] downloadChart(String id) {
        String[] urls = {
                CHART_MIRROR + id + "/maidata.txt",
                "https://adxdls.saop.cc/adxcs/" + id + "/maidata.txt?t=" + System.currentTimeMillis()
        };
        for (String u : urls) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(u).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(45000);
                c.setRequestProperty("User-Agent", "MaiPreviewNode/1.0");
                int code = c.getResponseCode();
                if (code == 200) {
                    byte[] b = readAll(c.getInputStream());
                    if (b.length > 64) {
                        return b;
                    }
                }
                Log.w(TAG, "拉谱面 " + u + " → HTTP " + code);
            } catch (Exception e) {
                Log.w(TAG, "拉谱面失败 " + u + " :: " + e);
            } finally {
                if (c != null) {
                    c.disconnect();
                }
            }
        }
        return null;
    }

    private void handleSave(Socket s, OutputStream out, InputStream in, Map<String, String> headers,
                            Map<String, String> params, String rawQuery) throws IOException {
        long len = -1;
        String cl = headers.get("content-length");
        if (cl != null) {
            try {
                len = Long.parseLong(cl.trim());
            } catch (NumberFormatException ignored) {
            }
        }
        if (len <= 0) {
            writeText(s, out, 411, "{\"ok\":false,\"error\":\"need content-length\"}");
            return;
        }
        if (len > 512L * 1024 * 1024) {
            writeText(s, out, 413, "{\"ok\":false,\"error\":\"too large\"}");
            return;
        }

        String chartId = firstNonEmpty(params.get("chart_id"), headers.get("x-chart-id"), "unknown");
        String diff = firstNonEmpty(params.get("diff"), headers.get("x-diff"), "0");
        String name = params.get("name");
        if (name == null || name.isEmpty()) {
            name = chartId + "_" + diff + ".mp4";
        }
        name = name.replace('/', '_').replace('\\', '_');
        if (!name.toLowerCase(Locale.ROOT).endsWith(".mp4")) {
            name = name + ".mp4";
        }

        File dir = StorageUtil.videoDir(app, Prefs.sp(app).getBoolean("save_public", false));
        File tmp = new File(dir, name + ".part");
        File dst = new File(dir, name);

        long got = 0;
        try (FileOutputStream fo = new FileOutputStream(tmp)) {
            byte[] buf = new byte[262144];
            while (got < len) {
                int want = (int) Math.min(buf.length, len - got);
                int r = in.read(buf, 0, want);
                if (r < 0) {
                    break;
                }
                fo.write(buf, 0, r);
                got += r;
            }
            fo.flush();
            fo.getFD().sync();
        }
        if (got != len) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            lastError = "save 短写 " + got + "/" + len;
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"short write\",\"got\":" + got + ",\"want\":" + len + "}");
            return;
        }
        if (dst.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dst.delete();
        }
        if (!tmp.renameTo(dst)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            lastError = "save 改名失败 " + dst;
            writeText(s, out, 500, "{\"ok\":false,\"error\":\"rename failed\"}");
            return;
        }
        saved.incrementAndGet();
        lastSavedName = name;
        Log.i(TAG, "已落盘 " + dst.getAbsolutePath() + " " + (len / 1048576) + "MB");
        writeText(s, out, 200, "{\"ok\":true,\"path\":\"" + esc(dst.getAbsolutePath()) + "\",\"size\":" + len
                + ",\"chart_id\":\"" + esc(chartId) + "\",\"diff\":\"" + esc(diff) + "\"}");
    }

    // ---------- HTTP 小工具 ----------

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        String s = "";
        while (buf.size() < 65536) {
            int b = in.read();
            if (b < 0) {
                break;
            }
            buf.write(b);
            if (b == '\n') {
                s = buf.toString("ISO-8859-1");
                if (s.endsWith("\r\n\r\n")) {
                    return s;
                }
            }
        }
        s = buf.toString("ISO-8859-1");
        return s.isEmpty() ? null : s;
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> m = new HashMap<>();
        if (q == null || q.isEmpty()) {
            return m;
        }
        for (String kv : q.split("&")) {
            int i = kv.indexOf('=');
            try {
                if (i > 0) {
                    m.put(URLDecoder.decode(kv.substring(0, i), "UTF-8"),
                            URLDecoder.decode(kv.substring(i + 1), "UTF-8"));
                } else if (i == 0) {
                    m.put(URLDecoder.decode(kv, "UTF-8"), "");
                }
            } catch (Exception ignored) {
            }
        }
        return m;
    }

    private static String firstNonEmpty(String a, String b, String def) {
        if (a != null && !a.isEmpty()) {
            return a;
        }
        if (b != null && !b.isEmpty()) {
            return b;
        }
        return def;
    }

    private static byte[] readAll(InputStream is) throws IOException {
        try {
            ByteArrayOutputStream b = new ByteArrayOutputStream(1 << 16);
            byte[] buf = new byte[16384];
            int r;
            while ((r = is.read(buf)) > 0) {
                b.write(buf, 0, r);
            }
            return b.toByteArray();
        } finally {
            try {
                is.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static void writeText(Socket s, OutputStream out, int code, String body) {
        try {
            byte[] b = body.getBytes(UTF8);
            String h = "HTTP/1.1 " + code + " " + statusText(code) + "\r\n"
                    + "Content-Type: application/json; charset=utf-8\r\n"
                    + "Content-Length: " + b.length + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(h.getBytes(UTF8));
            out.write(b);
            out.flush();
        } catch (IOException ignored) {
        }
    }

    private static void writeEmpty(Socket s, OutputStream out, int code, String... extraHeaders) {
        try {
            StringBuilder h = new StringBuilder("HTTP/1.1 " + code + " " + statusText(code) + "\r\n");
            // 预检响应必须带 Allow-Origin，否则浏览器直接判 CORS 失败：
            // worker.html 在 8777 源，编码结果要 POST 到 8780/save，属于跨源 + 非简单请求。
            h.append("Access-Control-Allow-Origin: *\r\n");
            for (int i = 0; i + 1 < extraHeaders.length; i += 2) {
                h.append(extraHeaders[i]).append(": ").append(extraHeaders[i + 1]).append("\r\n");
            }
            h.append("Content-Length: 0\r\nConnection: close\r\n\r\n");
            out.write(h.toString().getBytes(UTF8));
            out.flush();
        } catch (IOException ignored) {
        }
    }

    private static String statusText(int code) {
        switch (code) {
            case 200:
                return "OK";
            case 204:
                return "No Content";
            case 400:
                return "Bad Request";
            case 404:
                return "Not Found";
            case 411:
                return "Length Required";
            case 413:
                return "Payload Too Large";
            default:
                return "Error";
        }
    }

    private static String esc(String s) {
        if (s == null) {
            return "";
        }
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ").replace("\r", " ");
    }
}
