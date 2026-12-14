package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
)

func main() {
	apiURL := flag.String("api", "https://remote-api.ems.church", "Base URL of the EMS remote pairing Worker")
	flag.Parse()

	client, err := pairing.New(*apiURL, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid api url: %v\n", err)
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	sess, err := client.CreateSession(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "create session failed: %v\n", err)
		os.Exit(1)
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if closeErr := client.Close(closeCtx, sess); closeErr != nil && !isNotFound(closeErr) {
			fmt.Fprintf(os.Stderr, "close session warning: %v\n", closeErr)
		}
	}()

	fmt.Fprintf(os.Stderr, "Session %q created (room %q). Operator QR URL (short-lived, single-use):\n%s\n",
		sess.SessionID, sess.Room, sess.Pairing.URL)

	lines := make(chan string)
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		close(lines)
	}()

	handled := make(map[string]bool)
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			fmt.Fprintln(os.Stderr, "\nShutting down pairing demo...")
			return
		case <-ticker.C:
			st, err := client.Status(ctx, sess)
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				fmt.Fprintf(os.Stderr, "status poll error: %v\n", err)
				continue
			}

			for _, d := range st.Devices {
				if d.Status != "pending" || handled[d.DeviceID] {
					continue
				}
				handled[d.DeviceID] = true
				fmt.Fprintf(os.Stderr, "Approve %q (device %q)? [y/N]: ", d.Name, d.DeviceID)
				var answer string
				select {
				case <-ctx.Done():
					return
				case line, ok := <-lines:
					if !ok {
						return
					}
					answer = strings.TrimSpace(strings.ToLower(line))
				}

				if answer == "y" || answer == "yes" {
					if _, err := client.Approve(ctx, sess, d.DeviceID); err != nil {
						fmt.Fprintf(os.Stderr, "approve failed: %v\n", err)
						continue
					}
					creds, err := client.HostCredentials(ctx, sess)
					if err != nil {
						fmt.Fprintf(os.Stderr, "host credentials failed: %v\n", err)
						continue
					}
					fmt.Fprintf(os.Stderr, "Approved! room=%q approvedPeers=%d expiresAt=%s\n",
						creds.Room, len(creds.ApprovedPeers), creds.ExpiresAt.UTC().Format(time.RFC3339))
				} else {
					if _, err := client.Reject(ctx, sess, d.DeviceID); err != nil {
						fmt.Fprintf(os.Stderr, "reject failed: %v\n", err)
					} else {
						fmt.Fprintf(os.Stderr, "Rejected %q.\n", d.Name)
					}
				}
			}

			if !st.PairingActive {
				rot, err := client.RotatePairing(ctx, sess)
				if err != nil {
					fmt.Fprintf(os.Stderr, "rotate pairing failed: %v\n", err)
				} else {
					fmt.Fprintf(os.Stderr, "Pairing rotated (short-lived, single-use):\n%s\n", rot.URL)
				}
			}
		}
	}
}

func isNotFound(err error) bool {
	var apiErr *pairing.APIError
	return errors.As(err, &apiErr) && apiErr.Status == 404
}
