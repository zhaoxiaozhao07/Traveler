# 阶段 1：基于 Go 1.23 Alpine 静态编译零外部依赖单二进制程序
FROM golang:1.23-alpine AS builder

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal

ARG TARGETOS=linux
ARG TARGETARCH=amd64

RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/traveler-relay ./cmd/traveler-relay

# 阶段 2：极简无根 distroless 运行时镜像（仅包含静态二进制与 CA 证书）
FROM gcr.io/distroless/static-debian12:nonroot

WORKDIR /app
COPY --from=builder /out/traveler-relay /app/traveler-relay

ENV TRAVELER_RELAY_HOST=0.0.0.0 \
    TRAVELER_RELAY_PORT=4000 \
    TRAVELER_RELAY_DRAIN=false

EXPOSE 4000

USER nonroot:nonroot
ENTRYPOINT ["/app/traveler-relay"]
