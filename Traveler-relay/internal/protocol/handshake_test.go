package protocol

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

func mustMakeHandshake(t *testing.T, msgType string, key any) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{
		"type":         msgType,
		"key":          key,
		"capabilities": map[string]any{},
	})
	if err != nil {
		t.Fatalf("构造握手 JSON 失败: %v", err)
	}
	return b
}

func TestValidateHandshakeAcceptsValidX25519Keys(t *testing.T) {
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成 X25519 密钥对失败: %v", err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(priv.PublicKey().Bytes())

	for _, hsType := range []string{"hello", "e2ee_hello"} {
		payload := append([]byte("  \n\t"), mustMakeHandshake(t, hsType, pubB64)...)
		origCopy := append([]byte(nil), payload...)

		outcome, gotType := ValidateHandshake(payload)
		if outcome != HandshakeAccepted || gotType != hsType {
			t.Fatalf("合法公钥应通过校验 (type=%s)，实际 outcome=%v, gotType=%q", hsType, outcome, gotType)
		}
		if !bytes.Equal(payload, origCopy) {
			t.Fatalf("ValidateHandshake 不应修改输入切片")
		}
	}

	// 临界合法值：p - 2 = 2^255 - 21 (ebffff...7f) 不在低阶点黑名单中且 < p
	pMinus2, _ := hex.DecodeString("ebffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	outcome, gotType := ValidateHandshake(mustMakeHandshake(t, "e2ee_hello", base64.StdEncoding.EncodeToString(pMinus2)))
	if outcome != HandshakeAccepted || gotType != "e2ee_hello" {
		t.Fatalf("p-2 应为合法规范坐标，实际 outcome=%v", outcome)
	}
}

func TestValidateHandshakeRejectsAllSevenLowOrderKeys(t *testing.T) {
	allSeven := []string{
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000000",
		"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
		"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	}

	for idx, hexKey := range allSeven {
		raw, err := hex.DecodeString(hexKey)
		if err != nil {
			t.Fatalf("解码测试向量失败: %v", err)
		}
		encoded := base64.StdEncoding.EncodeToString(raw)

		for _, hsType := range []string{"hello", "e2ee_hello"} {
			outcome, gotType := ValidateHandshake(mustMakeHandshake(t, hsType, encoded))
			if outcome != HandshakeRejected || gotType != hsType {
				t.Fatalf("第 %d 个低阶点 (%s, type=%s) 应被拒绝，实际 outcome=%v", idx+1, hexKey, hsType, outcome)
			}
		}
	}
}

func TestValidateHandshakeRejectsMalformedAndNonCanonicalKeys(t *testing.T) {
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成 X25519 密钥失败: %v", err)
	}
	validRaw := priv.PublicKey().Bytes()
	canonical := base64.StdEncoding.EncodeToString(validRaw)

	// 构造带非零尾部填充位的 Base64（将 basepoint 的末尾 "A=" 改为 "B="）
	basepoint := make([]byte, 32)
	basepoint[0] = 9
	invalidPadBits := strings.TrimSuffix(base64.StdEncoding.EncodeToString(basepoint), "A=") + "B="

	// 构造高 bit 255 置位的非规范坐标（>= 2^255 > p）
	highBitKey := make([]byte, 32)
	highBitKey[0] = 9
	highBitKey[31] = 0x80

	// 构造带换行的非规范 Base64
	withNewline := canonical[:10] + "\n" + canonical[10:]

	// 构造含 '-' 或 '_' 的 URL-safe Base64 变体
	urlKeyBytes := make([]byte, 32)
	urlKeyBytes[0] = 0xFB
	urlKeyBytes[1] = 0xFF
	urlSafeKey := base64.URLEncoding.EncodeToString(urlKeyBytes)

	// 恰好等于 p = 2^255 - 19 (edff...7f 已在黑名单) 与 2^256 - 1 (全 ff)
	allFF := bytes.Repeat([]byte{0xFF}, 32)

	invalidKeys := []struct {
		name string
		val  any
	}{
		{"null", nil},
		{"数字", 42},
		{"空字符串", ""},
		{"对象", map[string]string{"k": "v"}},
		{"非法 Base64 字符", "not base64!"},
		{"31 字节密钥", base64.StdEncoding.EncodeToString(validRaw[:31])},
		{"33 字节密钥", base64.StdEncoding.EncodeToString(append(append([]byte(nil), validRaw...), 0x01))},
		{"缺少末尾等号填充", strings.TrimRight(canonical, "=")},
		{"非零尾部填充位", invalidPadBits},
		{"含换行符 Base64", withNewline},
		{"URL-safe Base64", urlSafeKey},
		{"高比特置位非规范坐标", base64.StdEncoding.EncodeToString(highBitKey)},
		{"全 0xFF 超过素数 p", base64.StdEncoding.EncodeToString(allFF)},
	}

	for _, tc := range invalidKeys {
		t.Run(tc.name, func(t *testing.T) {
			outcome, gotType := ValidateHandshake(mustMakeHandshake(t, "e2ee_hello", tc.val))
			if outcome != HandshakeRejected || gotType != "e2ee_hello" {
				t.Fatalf("用例 %q 应被拒绝，实际 outcome=%v, type=%q", tc.name, outcome, gotType)
			}
		})
	}

	// 缺失 key 字段本身
	missingKeyPayload := []byte(`{"type":"e2ee_hello"}`)
	if outcome, gotType := ValidateHandshake(missingKeyPayload); outcome != HandshakeRejected || gotType != "e2ee_hello" {
		t.Fatalf("缺失 key 字段应被拒绝，实际 outcome=%v, type=%q", outcome, gotType)
	}
}

func TestValidateHandshakeLeavesNonHandshakeOpaque(t *testing.T) {
	cases := [][]byte{
		{},
		bytes.Repeat([]byte{0xFF}, 64),
		[]byte(`{"type":"ping"}`),
		[]byte(`{"type":"e2ee_ready","protected":{"v":1,"message":"abc"}}`),
		[]byte(`{"type":"hello"`), // 非法截断 JSON
		[]byte(`["hello"]`),
		[]byte("plain text frame"),
	}

	for i, payload := range cases {
		outcome, gotType := ValidateHandshake(payload)
		if outcome != HandshakeNotHandshake || gotType != "" {
			t.Fatalf("第 %d 条非握手帧应返回 HandshakeNotHandshake，实际 outcome=%v, type=%q", i, outcome, gotType)
		}
	}
}
