package server

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/config"
	"traveler-relay/internal/hub"
	"traveler-relay/internal/protocol"
)

// Handler 负责挂载 /ws、/health、/ready、/metrics 路由并执行升级前校验与容量保护。
type Handler struct {
	manager *hub.Manager
	metrics *Metrics
	logger  *slog.Logger
	mux     *http.ServeMux
}

// NewHandler 构建中转服务 HTTP 路由处理器。
func NewHandler(manager *hub.Manager, metrics *Metrics, logger *slog.Logger) *Handler {
	if metrics == nil {
		metrics = NewMetrics()
	}
	if logger == nil {
		logger = slog.Default()
	}

	h := &Handler{
		manager: manager,
		metrics: metrics,
		logger:  logger,
		mux:     http.NewServeMux(),
	}
	h.mux.HandleFunc("/health", h.handleHealth)
	h.mux.HandleFunc("/ready", h.handleReady)
	h.mux.HandleFunc("/metrics", h.handleMetrics)
	h.mux.HandleFunc("/ws", h.handleWS)
	h.mux.HandleFunc("/", h.handleNotFound)
	return h
}

// ServeHTTP 实现 http.Handler 接口。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mux.ServeHTTP(w, r)
}

// NewHTTPServer 构造带预升级超时保护且升级后豁免空闲超时的标准 http.Server。
func NewHTTPServer(cfg config.Config, handler http.Handler) *http.Server {
	idleTimeout := cfg.HTTPIdleTimeout()
	return &http.Server{
		Addr:              cfg.ListenAddr(),
		Handler:           handler,
		ReadHeaderTimeout: idleTimeout,
		IdleTimeout:       idleTimeout,
		// 注意：严禁在此设置全局 ReadTimeout / WriteTimeout，以免影响升级后的长生命周期 WebSocket 连接。
	}
}

func (h *Handler) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}
}

func (h *Handler) handleReady(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if h.manager.IsReady() {
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write([]byte(`{"status":"ready"}`))
		}
		return
	}
	w.WriteHeader(http.StatusServiceUnavailable)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(`{"status":"unready"}`))
	}
}

func (h *Handler) handleMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	body := h.metrics.Render(h.manager.Stats())
	w.Header().Set("Content-Type", MetricsContentType)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(body))
	}
}

func (h *Handler) handleWS(w http.ResponseWriter, r *http.Request) {
	// 1. 升级前执行可选密钥鉴权（401）与 URL Query 参数严格校验（400）。
	params, err := protocol.ParseRequest(r, h.manager.Config().AuthSecret)
	if err != nil {
		if qe, ok := protocol.AsQueryError(err); ok {
			writePlainError(w, qe.StatusCode, qe.Message)
			return
		}
		writePlainError(w, http.StatusInternalServerError, "Internal server error")
		return
	}

	// 2. 校验是否为合法的 HTTP -> WebSocket Upgrade 请求。
	if !isWebSocketUpgrade(r) {
		w.Header().Set("Upgrade", "websocket")
		w.Header().Set("Connection", "Upgrade")
		writePlainError(w, http.StatusUpgradeRequired, "Expected WebSocket upgrade")
		return
	}

	// 3. 升级前执行排空拦截与节点容量准入控制（503）。
	release, err := h.manager.AdmitUpgrade(params)
	if err != nil {
		switch {
		case errors.Is(err, hub.ErrDraining):
			writePlainError(w, http.StatusServiceUnavailable, "draining")
		case errors.Is(err, hub.ErrMemoryPressure):
			writePlainError(w, http.StatusServiceUnavailable, protocol.ReasonRelayMemoryPressure)
		case errors.Is(err, hub.ErrConnectionCapacity):
			writePlainError(w, http.StatusServiceUnavailable, "Relay connection capacity")
		default:
			writePlainError(w, http.StatusServiceUnavailable, "Relay capacity unavailable")
		}
		return
	}
	defer release()

	// 4. 清除升级前可能遗留的读写超时，确保升级后的 WebSocket 豁免 HTTP 空闲超时。
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})
	_ = rc.SetWriteDeadline(time.Time{})

	// 5. 执行 WebSocket 升级（零知识公网中转允许跨源连接，并关闭压缩防止密文放大与 CRIME 风险）。
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		h.logger.Debug("WebSocket 升级失败", "err", err)
		return
	}

	// 6. 移交中转会话管理器执行完整生命周期循环。
	h.manager.HandleConn(conn, params)
}

func (h *Handler) handleNotFound(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	_, _ = w.Write([]byte("not found\n"))
}

func writePlainError(w http.ResponseWriter, statusCode int, message string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(statusCode)
	_, _ = w.Write([]byte(message))
}

func isWebSocketUpgrade(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	if !headerContainsToken(r.Header.Values("Connection"), "upgrade") {
		return false
	}
	if !headerContainsToken(r.Header.Values("Upgrade"), "websocket") {
		return false
	}
	return true
}

func headerContainsToken(values []string, target string) bool {
	for _, v := range values {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), target) {
				return true
			}
		}
	}
	return false
}
