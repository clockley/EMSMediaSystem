// Command remote-rpc is the EMS mobile remote sidecar. It speaks newline-
// delimited JSON-RPC 2.0 over stdio with the Electron main process. Stdout is
// reserved for protocol messages; stderr carries sanitized diagnostics only.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"emsmediasystem/remote-rpc/internal/host"
	"emsmediasystem/remote-rpc/internal/pairing"
	"emsmediasystem/remote-rpc/internal/peer"
	"emsmediasystem/remote-rpc/internal/rpc"
	"emsmediasystem/remote-rpc/internal/signaling"
)

func main() {
	relayOnly := flag.Bool("relay-only", false, "force TURN relay candidates (diagnostics)")
	flag.Parse()
	log.SetFlags(0)
	log.SetPrefix("remote-rpc: ")
	log.SetOutput(os.Stderr)

	if err := run(os.Stdin, os.Stdout, *relayOnly); err != nil {
		fmt.Fprintln(os.Stderr, "remote-rpc:", err)
		os.Exit(1)
	}
}

func run(in io.Reader, out io.Writer, relayOnly bool) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	conn := rpc.New(in, out, rpc.Options{})
	svc := host.New(host.Config{
		ResumeDirectory: os.Getenv("EMS_REMOTE_PROFILE_DIR"),
		NewAPI:          func(baseURL string) (host.PairingAPI, error) { return pairing.New(baseURL, nil) },
		Dial: func(ctx context.Context, cfg signaling.Config) (host.SignalConn, error) {
			return signaling.Dial(ctx, cfg)
		},
		NewPeer: func(cfg peer.Config, h peer.Handlers) (host.PeerConn, error) {
			return peer.New(cfg, h)
		},
		Main:      host.RPCMain{Conn: conn},
		Logf:      log.Printf,
		RelayOnly: relayOnly,
	})
	host.Register(conn, svc)

	err := conn.Serve(ctx)
	// Main closing our stdin (or exiting) is the normal shutdown signal. Release
	// the pairing session, peers, signaling and goroutines before exiting.
	stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = svc.Shutdown(stopCtx)
	if err == nil || errors.Is(err, io.EOF) || errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
