package protocol

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"
)

// Role 表示 WebSocket 接入方角色。
type Role string

const (
	RoleServer Role = "server"
	RoleClient Role = "client"
)

// 精确 HTTP 400 / 401 参数错误文案（严格对齐 PaseoRelay.Connection 与开发手册 2.3）。
const (
	ErrMsgInvalidRole         = "Missing or invalid role parameter"
	ErrMsgMissingServerID     = "Missing serverId parameter"
	ErrMsgServerIDTooLong     = "serverId is too long"
	ErrMsgInvalidVersion      = "Invalid v parameter (expected 1 or 2)"
	ErrMsgConnectionIDTooLong = "connectionId is too long"
	ErrMsgUnauthorized        = "Unauthorized"
)

// QueryError 表示 WebSocket 升级前 HTTP 参数或鉴权校验失败。
type QueryError struct {
	StatusCode int
	Message    string
}

func (e *QueryError) Error() string {
	return e.Message
}

// ConnectionParams 描述校验通过后的 /ws 连接路由参数。
type ConnectionParams struct {
	ServerID     string
	Role         Role
	Version      int
	ConnectionID string
}

// IsControl 判断当前连接是否为 v2 Daemon 控制通道（role=server, v=2, connectionId 为空）。
func (p ConnectionParams) IsControl() bool {
	return p.Version == 2 && p.Role == RoleServer && p.ConnectionID == ""
}

// IsDaemonData 判断当前连接是否为 v2 Daemon 数据通道（role=server, v=2, connectionId 非空）。
func (p ConnectionParams) IsDaemonData() bool {
	return p.Version == 2 && p.Role == RoleServer && p.ConnectionID != ""
}

// IsV2Client 判断当前连接是否为 v2 客户端数据通道（role=client, v=2）。
func (p ConnectionParams) IsV2Client() bool {
	return p.Version == 2 && p.Role == RoleClient
}

// ParseRequest 在 WebSocket 升级前执行可选接入密钥校验与 URL Query 参数解析。
func ParseRequest(r *http.Request, authSecret string) (ConnectionParams, error) {
	query := r.URL.Query()
	if authSecret != "" {
		provided := r.Header.Get("x-relay-secret")
		if provided == "" {
			provided = query.Get("relaySecret")
		}
		if subtle.ConstantTimeCompare([]byte(provided), []byte(authSecret)) != 1 {
			return ConnectionParams{}, &QueryError{
				StatusCode: http.StatusUnauthorized,
				Message:    ErrMsgUnauthorized,
			}
		}
	}
	return ParseQuery(query)
}

// ParseQuery 校验并解析 /ws 的 URL 查询参数，不合法时返回带精确错误消息的 *QueryError。
func ParseQuery(query url.Values) (ConnectionParams, error) {
	role, err := parseRole(query.Get("role"))
	if err != nil {
		return ConnectionParams{}, err
	}

	serverID, err := parseServerID(query.Get("serverId"))
	if err != nil {
		return ConnectionParams{}, err
	}

	version, err := parseVersion(query.Get("v"))
	if err != nil {
		return ConnectionParams{}, err
	}

	connID, err := parseConnectionID(version, role, query.Get("connectionId"))
	if err != nil {
		return ConnectionParams{}, err
	}

	return ConnectionParams{
		ServerID:     serverID,
		Role:         role,
		Version:      version,
		ConnectionID: connID,
	}, nil
}

func parseRole(raw string) (Role, error) {
	switch raw {
	case string(RoleServer):
		return RoleServer, nil
	case string(RoleClient):
		return RoleClient, nil
	default:
		return "", &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    ErrMsgInvalidRole,
		}
	}
}

func parseServerID(raw string) (string, error) {
	if raw == "" || !utf8.ValidString(raw) {
		return "", &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    ErrMsgMissingServerID,
		}
	}
	if len(raw) > MaxRouteIDBytes {
		return "", &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    ErrMsgServerIDTooLong,
		}
	}
	return raw, nil
}

func parseVersion(raw string) (int, error) {
	switch strings.TrimSpace(raw) {
	case "", "1":
		return 1, nil
	case "2":
		return 2, nil
	default:
		return 0, &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    ErrMsgInvalidVersion,
		}
	}
}

func parseConnectionID(version int, role Role, raw string) (string, error) {
	if version == 1 {
		return "", nil
	}

	trimmed := strings.TrimSpace(raw)
	if !utf8.ValidString(trimmed) {
		return "", &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    "Invalid connectionId parameter",
		}
	}
	if len(trimmed) > MaxRouteIDBytes {
		return "", &QueryError{
			StatusCode: http.StatusBadRequest,
			Message:    ErrMsgConnectionIDTooLong,
		}
	}
	if role == RoleClient && trimmed == "" {
		return GenerateConnectionID()
	}
	return trimmed, nil
}

// GenerateConnectionID 使用密码学安全随机数生成形如 "conn_<16位小写hex>" 的客户端连接标识。
func GenerateConnectionID() (string, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("生成 connectionId 随机数失败: %w", err)
	}
	return "conn_" + hex.EncodeToString(buf[:]), nil
}

// AsQueryError 提取升级前参数或鉴权校验错误。
func AsQueryError(err error) (*QueryError, bool) {
	var qe *QueryError
	if errors.As(err, &qe) {
		return qe, true
	}
	return nil, false
}
