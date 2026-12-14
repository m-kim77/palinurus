package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"

	"github.com/m-kim77/palinurus/helper/internal/localfile"
)

const (
	hostName         = "com.palinurus.helper"
	storeExtensionID = "miecandkblgfibcpkblefnkpolennldb"
)

var extensionIDPattern = regexp.MustCompile(`^[a-p]{32}$`)

type nativeManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

func installCurrentManifest(args []string) error {
	if runtime.GOOS != "darwin" {
		return errors.New("install-manifest requires macOS")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if err := installManifest(args, home, executable); err != nil {
		return err
	}
	fmt.Println(manifestPath(home))
	return nil
}

func manifestPath(home string) string {
	return filepath.Join(home, "Library", "Application Support", "Google", "Chrome",
		"NativeMessagingHosts", hostName+".json")
}

func installManifest(args []string, home, executable string) error {
	flags := flag.NewFlagSet("install-manifest", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	devID := flags.String("dev-id", "", "Chrome extension ID to allow alongside the store ID")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("usage: palinurus-helper install-manifest [--dev-id <id>]")
	}
	if !filepath.IsAbs(executable) {
		return errors.New("native host executable path must be absolute")
	}
	origins := []string{"chrome-extension://" + storeExtensionID + "/"}
	if *devID != "" {
		if !extensionIDPattern.MatchString(*devID) {
			return errors.New("development ID must contain 32 lowercase letters from a to p")
		}
		if *devID != storeExtensionID {
			origins = append(origins, "chrome-extension://"+*devID+"/")
		}
	}
	return localfile.WriteJSON(manifestPath(home), nativeManifest{
		Name: hostName, Description: "Palinurus helper", Path: executable, Type: "stdio", AllowedOrigins: origins,
	})
}
