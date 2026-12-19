APP_NAME := traveler-relay
CMD_PKG := ./cmd/traveler-relay
DIST_DIR := dist
LDFLAGS := -s -w

.PHONY: all tidy test race vet build build-all docker-build clean

all: test build

tidy:
	go mod tidy

vet:
	go vet ./...

test:
	go test -v ./...

race:
	go test -race -v ./...

build:
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o $(APP_NAME) $(CMD_PKG)

build-windows:
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(APP_NAME).exe $(CMD_PKG)

build-all:
	mkdir -p $(DIST_DIR)
	CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(DIST_DIR)/$(APP_NAME)-linux-amd64 $(CMD_PKG)
	CGO_ENABLED=0 GOOS=linux   GOARCH=arm64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(DIST_DIR)/$(APP_NAME)-linux-arm64 $(CMD_PKG)
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(DIST_DIR)/$(APP_NAME)-windows-amd64.exe $(CMD_PKG)
	CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(DIST_DIR)/$(APP_NAME)-darwin-arm64 $(CMD_PKG)

docker-build:
	docker build -t $(APP_NAME):latest .

clean:
	rm -rf $(DIST_DIR) $(APP_NAME) $(APP_NAME).exe
