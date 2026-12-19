package protocol

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"math/big"
)

// HandshakeOutcome 表示无状态握手校验器的判定结论。
type HandshakeOutcome int

const (
	// HandshakeNotHandshake 表示非握手帧，应原样盲转不干涉。
	HandshakeNotHandshake HandshakeOutcome = iota
	// HandshakeAccepted 表示合法的 hello / e2ee_hello 握手帧，允许转发。
	HandshakeAccepted
	// HandshakeRejected 表示握手帧中的 X25519 公钥不符合规范，必须以 1008 关闭客户端且禁止转发。
	HandshakeRejected
)

const (
	HandshakeTypeHello     = "hello"
	HandshakeTypeE2EEHello = "e2ee_hello"
)

// fieldPrime 为 Curve25519 有限域素数 p = 2^255 - 19。
var fieldPrime = func() *big.Int {
	p := new(big.Int).Lsh(big.NewInt(1), 255)
	return p.Sub(p, big.NewInt(19))
}()

// unsupportedPublicKeys 严格复刻 paseo-relay 的 7 个 X25519 低阶点/非规范公钥黑名单。
var unsupportedPublicKeys = func() map[[32]byte]struct{} {
	hexList := []string{
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000000",
		"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
		"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	}
	set := make(map[[32]byte]struct{}, len(hexList))
	for _, h := range hexList {
		raw, err := hex.DecodeString(h)
		if err != nil || len(raw) != 32 {
			panic("invalid static X25519 blacklist entry: " + h)
		}
		var key [32]byte
		copy(key[:], raw)
		set[key] = struct{}{}
	}
	return set
}()

// ValidateHandshake 无状态检查由 Client 发往 Daemon 的单帧载荷。
// 仅当首非空字节为 '{' 且 JSON 顶层 "type" 为 "hello" 或 "e2ee_hello" 时触发 5 步 X25519 公钥规范校验；
// 其余载荷直接返回 HandshakeNotHandshake，且绝不修改输入切片 payload。
func ValidateHandshake(payload []byte) (HandshakeOutcome, string) {
	first := firstNonSpaceByte(payload)
	if first != '{' {
		return HandshakeNotHandshake, ""
	}

	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(payload, &envelope); err != nil || envelope == nil {
		return HandshakeNotHandshake, ""
	}

	rawType, ok := envelope["type"]
	if !ok {
		return HandshakeNotHandshake, ""
	}

	var handshakeType string
	if err := json.Unmarshal(rawType, &handshakeType); err != nil {
		return HandshakeNotHandshake, ""
	}
	if handshakeType != HandshakeTypeHello && handshakeType != HandshakeTypeE2EEHello {
		return HandshakeNotHandshake, ""
	}

	rawKey, ok := envelope["key"]
	if !ok {
		return HandshakeRejected, handshakeType
	}

	// 校验第 1 步："key" 必须为 JSON 字符串且非空（排除 null、数值、对象、数组）。
	var encoded string
	if firstNonSpaceByte(rawKey) != '"' {
		return HandshakeRejected, handshakeType
	}
	if err := json.Unmarshal(rawKey, &encoded); err != nil || encoded == "" {
		return HandshakeRejected, handshakeType
	}

	if !IsValidX25519PublicKey(encoded) {
		return HandshakeRejected, handshakeType
	}
	return HandshakeAccepted, handshakeType
}

// IsValidX25519PublicKey 对 Base64 编码的 X25519 公钥执行完整 5 步规范校验。
func IsValidX25519PublicKey(encoded string) bool {
	if encoded == "" {
		return false
	}

	// 校验第 2 步：标准带 '=' 填充 Base64 解码且精确为 32 字节。
	rawKey, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(rawKey) != 32 {
		return false
	}

	// 校验第 3 步：标准 Base64 往返编码完全相等（拒绝缺填充、URL-safe、空白符、非零尾位）。
	if base64.StdEncoding.EncodeToString(rawKey) != encoded {
		return false
	}

	// 校验第 4 步：按 256-bit 小端无符号整数解析，必须严格小于素数 p = 2^255 - 19。
	if !isCanonicalCoordinate(rawKey) {
		return false
	}

	// 校验第 5 步：命中 7 个低阶点/非规范公钥黑名单则拒绝。
	var keyArr [32]byte
	copy(keyArr[:], rawKey)
	if _, blocked := unsupportedPublicKeys[keyArr]; blocked {
		return false
	}

	return true
}

func isCanonicalCoordinate(littleEndianKey []byte) bool {
	var bigEndian [32]byte
	for i := 0; i < 32; i++ {
		bigEndian[31-i] = littleEndianKey[i]
	}
	coord := new(big.Int).SetBytes(bigEndian[:])
	return coord.Cmp(fieldPrime) < 0
}

func firstNonSpaceByte(b []byte) byte {
	for _, c := range b {
		switch c {
		case ' ', '\t', '\r', '\n':
			continue
		default:
			return c
		}
	}
	return 0
}
