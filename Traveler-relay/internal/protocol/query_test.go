package protocol

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
)

func TestParseQueryValidCases(t *testing.T) {
	// v1 缺省与显式
	for _, rawV := range []string{"", "   ", "1", " 1 "} {
		q := url.Values{
			"role":         {"server"},
			"serverId":     {"srv_abc"},
			"v":            {rawV},
			"connectionId": {"ignored_in_v1"},
		}
		p, err := ParseQuery(q)
		if err != nil {
			t.Fatalf("解析合法 v1 参数失败 (v=%q): %v", rawV, err)
		}
		if p.Version != 1 || p.Role != RoleServer || p.ServerID != "srv_abc" || p.ConnectionID != "" {
			t.Fatalf("v1 解析结果不符合预期: %+v", p)
		}
	}

	// v2 Control WS
	pCtrl, err := ParseQuery(url.Values{
		"role":     {"server"},
		"serverId": {"srv_v2"},
		"v":        {" 2 "},
	})
	if err != nil {
		t.Fatalf("解析 v2 Control 参数失败: %v", err)
	}
	if !pCtrl.IsControl() || pCtrl.IsDaemonData() || pCtrl.IsV2Client() {
		t.Fatalf("应识别为 v2 Control WS: %+v", pCtrl)
	}

	// v2 Daemon Data WS
	pData, err := ParseQuery(url.Values{
		"role":         {"server"},
		"serverId":     {"srv_v2"},
		"v":            {"2"},
		"connectionId": {"  conn_1234567890abcdef  "},
	})
	if err != nil {
		t.Fatalf("解析 v2 Data 参数失败: %v", err)
	}
	if !pData.IsDaemonData() || pData.ConnectionID != "conn_1234567890abcdef" {
		t.Fatalf("应识别为 v2 Daemon Data WS 并裁剪空白: %+v", pData)
	}

	// v2 Client 自动生成 conn_<16hex>
	connIDRe := regexp.MustCompile(`^conn_[0-9a-f]{16}$`)
	seen := make(map[string]struct{})
	for i := 0; i < 32; i++ {
		pClient, err := ParseQuery(url.Values{
			"role":     {"client"},
			"serverId": {strings.Repeat("a", MaxRouteIDBytes)},
			"v":        {"2"},
		})
		if err != nil {
			t.Fatalf("解析 v2 Client 参数失败: %v", err)
		}
		if !pClient.IsV2Client() {
			t.Fatalf("应识别为 v2 Client: %+v", pClient)
		}
		if !connIDRe.MatchString(pClient.ConnectionID) {
			t.Fatalf("自动生成的 connectionId 格式不符: %q", pClient.ConnectionID)
		}
		if _, dup := seen[pClient.ConnectionID]; dup {
			t.Fatalf("生成了重复的 connectionId: %q", pClient.ConnectionID)
		}
		seen[pClient.ConnectionID] = struct{}{}
	}
}

func TestParseQueryInvalidCases(t *testing.T) {
	// 86 个 3 字节中文字符 = 258 字节，超过 256 字节上限
	tooLongUTF8 := strings.Repeat("中", 86)

	cases := []struct {
		name    string
		query   url.Values
		wantMsg string
	}{
		{
			name:    "缺少 role",
			query:   url.Values{"serverId": {"s1"}},
			wantMsg: ErrMsgInvalidRole,
		},
		{
			name:    "非法 role",
			query:   url.Values{"role": {"admin"}, "serverId": {"s1"}},
			wantMsg: ErrMsgInvalidRole,
		},
		{
			name:    "缺少 serverId",
			query:   url.Values{"role": {"client"}},
			wantMsg: ErrMsgMissingServerID,
		},
		{
			name:    "空 serverId",
			query:   url.Values{"role": {"client"}, "serverId": {""}},
			wantMsg: ErrMsgMissingServerID,
		},
		{
			name:    "serverId 超过 256 字节(ASCII)",
			query:   url.Values{"role": {"client"}, "serverId": {strings.Repeat("x", 257)}},
			wantMsg: ErrMsgServerIDTooLong,
		},
		{
			name:    "serverId 超过 256 字节(UTF-8)",
			query:   url.Values{"role": {"client"}, "serverId": {tooLongUTF8}},
			wantMsg: ErrMsgServerIDTooLong,
		},
		{
			name:    "非法版本号 v=3",
			query:   url.Values{"role": {"client"}, "serverId": {"s1"}, "v": {"3"}},
			wantMsg: ErrMsgInvalidVersion,
		},
		{
			name:    "非法版本号 v=abc",
			query:   url.Values{"role": {"server"}, "serverId": {"s1"}, "v": {"abc"}},
			wantMsg: ErrMsgInvalidVersion,
		},
		{
			name:    "connectionId 超过 256 字节",
			query:   url.Values{"role": {"client"}, "serverId": {"s1"}, "v": {"2"}, "connectionId": {strings.Repeat("c", 257)}},
			wantMsg: ErrMsgConnectionIDTooLong,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseQuery(tc.query)
			if err == nil {
				t.Fatalf("预期返回错误 %q，但得到 nil", tc.wantMsg)
			}
			qe, ok := AsQueryError(err)
			if !ok {
				t.Fatalf("预期返回 *QueryError，实际为 %T", err)
			}
			if qe.StatusCode != http.StatusBadRequest {
				t.Fatalf("预期状态码 400，实际为 %d", qe.StatusCode)
			}
			if qe.Message != tc.wantMsg {
				t.Fatalf("预期错误文案 %q，实际为 %q", tc.wantMsg, qe.Message)
			}
		})
	}
}

func TestParseRequestAuthSecret(t *testing.T) {
	const secret = "s3cr3t-relay-token"

	// 缺少密钥 -> 401
	reqMissing := httptest.NewRequest(http.MethodGet, "/ws?role=client&serverId=s1&v=2", nil)
	_, err := ParseRequest(reqMissing, secret)
	qe, ok := AsQueryError(err)
	if !ok || qe.StatusCode != http.StatusUnauthorized || qe.Message != ErrMsgUnauthorized {
		t.Fatalf("缺少密钥应返回 401 Unauthorized，实际: %v", err)
	}

	// 错误密钥 -> 401
	reqWrong := httptest.NewRequest(http.MethodGet, "/ws?role=client&serverId=s1&v=2&relaySecret=wrong", nil)
	_, err = ParseRequest(reqWrong, secret)
	qe, ok = AsQueryError(err)
	if !ok || qe.StatusCode != http.StatusUnauthorized {
		t.Fatalf("错误密钥应返回 401，实际: %v", err)
	}

	// 通过 Header 校验成功
	reqHeader := httptest.NewRequest(http.MethodGet, "/ws?role=server&serverId=s1&v=2", nil)
	reqHeader.Header.Set("x-relay-secret", secret)
	if _, err := ParseRequest(reqHeader, secret); err != nil {
		t.Fatalf("合法 x-relay-secret Header 应通过: %v", err)
	}

	// 通过 Query relaySecret 校验成功
	reqQuery := httptest.NewRequest(http.MethodGet, "/ws?role=client&serverId=s1&v=2&relaySecret="+secret, nil)
	if _, err := ParseRequest(reqQuery, secret); err != nil {
		t.Fatalf("合法 relaySecret query 应通过: %v", err)
	}
}
