package main

import (
	"errors"
	"log"
	"os"
	"slices"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

const (
	msgProtectionFailed = "폴더 보호를 적용하지 못해 CLI를 시작하지 않았습니다. " +
		"보호 없이 시작하려면 ‘보호 없이 이번만 시작’을 눌러 주세요."
	msgProtectionConfirm = "이 세션은 폴더 보호가 일부만 적용됩니다. " +
		"이유를 확인하고, 그래도 시작하려면 확인을 눌러 주세요."
)

// prepareTimeout bounds folder checks, so a stale network mount cannot hang start.
const prepareTimeout = 5 * time.Second

var errPrepareTimeout = errors.New("folder protection preparation timed out")

type prepareFunc func(sandbox.Rights, sandbox.Env) (*sandbox.Plan, error)

// supportFunc reports how the selected CLI applies a plan. Tests set it to
// replace the adapter's own report.
type supportFunc func(*sandbox.Plan) sandbox.Support

// planProtector is an adapter that applies a plan to its CLI before start:
// it writes the CLI's settings and checks them without a model (§7 steps 3
// and 4). An adapter without it reports nothing applied.
type planProtector interface {
	Protect(plan *sandbox.Plan, workDir string) sandbox.Support
}

// protectedPaths is an adapter that knows where its CLI keeps state and
// where the helper looks for its binary; every protected session, whatever
// its CLI, gets them as write denies.
type protectedPaths interface {
	ProtectedPaths() []sandbox.OwnedPath
}

type prepared struct {
	plan *sandbox.Plan
	err  error
}

// protection runs §7 for one start request. It returns the plan (nil when
// no protection applies) and the status to report. ok is false when the CLI
// must not start; the panel has then been told why.
//
// confirm_unprotected (red) and confirm_partial (orange that asks first) are
// read from this request only and never stored, so the next start asks
// again. Each answers only its own status: a partial confirmation whose start
// turns out red is refused and asks for confirm_unprotected.
func (h *host) protection(req request, cli session.Adapter, workDir string, accountPaths []sandbox.OwnedPath, otherAccounts []string) (plan *sandbox.Plan, status sandbox.Status, ok bool) {
	if req.Rights == nil {
		return nil, sandbox.None(), true
	}
	plan, status, stale := h.decideProtection(*req.Rights, cli, workDir, accountPaths, otherAccounts)
	switch {
	case !status.Blocks():
		return plan, status, true
	case status.Level == sandbox.LevelRed:
		discardPlan(plan)
		if req.ConfirmUnprotected {
			// The user chose to run without protection, so it starts as today.
			return nil, status.StartedUnprotected(), true
		}
		h.refuseStart("protection_failed", msgProtectionFailed, status, stale)
	default:
		if req.ConfirmPartial {
			// Partial protection the user accepted: the plan still applies.
			return plan, status.Confirmed(), true
		}
		discardPlan(plan)
		h.refuseStart("protection_needs_confirm", msgProtectionConfirm, status, nil)
	}
	return nil, status, false
}

func (h *host) decideProtection(rights sandbox.Rights, cli session.Adapter, workDir string, accountPaths []sandbox.OwnedPath, otherAccounts []string) (*sandbox.Plan, sandbox.Status, []string) {
	plan, err := h.prepareInTime(rights, accountPaths, otherAccounts)
	switch {
	case errors.Is(err, errPrepareTimeout):
		log.Printf("folder protection failed: %v", err)
		return nil, sandbox.Red(sandbox.MsgPrepareTimeout), nil
	case err != nil:
		log.Printf("folder protection failed: %v", err)
		return nil, sandbox.Red(sandbox.UserMessage(err)), h.staleFoldersOf(rights, err)
	}
	support := sandbox.Support{}
	if h.support != nil {
		support = h.support(plan)
	} else if protector, ok := cli.(planProtector); ok {
		support = protector.Protect(plan, workDir)
	}
	return plan, sandbox.Decide(support), nil
}

// staleFoldersOf lists, when err is a folder that is gone or no longer a
// folder, every such folder of the rights, so the panel can ask for all of
// them at once. Any other failure lists none.
func (h *host) staleFoldersOf(rights sandbox.Rights, err error) []string {
	var failed *sandbox.RightsError
	if !errors.As(err, &failed) || (failed.Kind != sandbox.ErrNotFound && failed.Kind != sandbox.ErrNotDirectory && failed.Kind != sandbox.ErrMoved) {
		return nil
	}
	return h.staleRightsFolders(rights, failed)
}

// refuseStart tells the panel a start was not made. staleFolders, when any,
// are the folders to pick again (reason_code "folders_stale"); the status and
// its reasons stay as they were, for a panel that does not read the list.
func (h *host) refuseStart(code, message string, status sandbox.Status, staleFolders []string) {
	wire := status.Wire()
	refusal := errorMessage{Type: "error", Code: code, Message: message, Protection: &wire}
	// Only paths the panel's parser accepts: one it would drop must not
	// cost the whole refusal.
	if listed := slices.DeleteFunc(slices.Clone(staleFolders), func(path string) bool { return !wirePath(path) }); len(listed) > 0 {
		refusal.ReasonCode, refusal.Folders = reasonFoldersStale, listed[:min(len(listed), sandbox.MaxFolders)]
	}
	h.send(refusal)
}

// reasonFoldersStale is the reason_code of a start refused because a stored
// folder moved or was deleted.
const reasonFoldersStale = "folders_stale"

// prepareInTime runs Prepare with a deadline. A late result is discarded so
// its session folder does not stay on disk. While an earlier Prepare is
// still stuck, no new one is started.
func (h *host) prepareInTime(rights sandbox.Rights, accountPaths []sandbox.OwnedPath, otherAccounts []string) (*sandbox.Plan, error) {
	if !h.preparing.CompareAndSwap(false, true) {
		return nil, errPrepareTimeout
	}
	prepare, timeout := h.prepare, h.prepareTimeout
	if prepare == nil {
		prepare = sandbox.Prepare
	}
	if timeout <= 0 {
		timeout = prepareTimeout
	}
	done := make(chan prepared, 1)
	go func() {
		// Collecting the CLIs' paths reads the login shell and stats and
		// opens files, so it runs under the same deadline.
		plan, err := prepare(rights, h.sandboxEnv(accountPaths, otherAccounts))
		h.preparing.Store(false)
		done <- prepared{plan, err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case result := <-done:
		return result.plan, result.err
	case <-timer.C:
		go func() { discardPlan((<-done).plan) }()
		return nil, errPrepareTimeout
	}
}

// sandboxEnv is where Palinurus keeps its files plus the write denies of the
// CLIs' state folders: the presets' own, this start's account folders, and
// the account folders of every start so far. otherAccounts are the folders of
// the saved accounts this session is not on: read and write denied.
func (h *host) sandboxEnv(accountPaths []sandbox.OwnedPath, otherAccounts []string) sandbox.Env {
	exe := h.helperExe
	if exe == "" {
		exe, _ = os.Executable()
	}
	var extra []sandbox.OwnedPath
	for _, preset := range h.presets {
		if paths, ok := preset.adapter.(protectedPaths); ok {
			extra = append(extra, paths.ProtectedPaths()...)
		}
	}
	// An entry that names its CLI (a re-opened own folder) comes first and wins.
	for _, path := range slices.Concat(accountPaths, h.knownAccountPaths()) {
		if !slices.ContainsFunc(extra, func(have sandbox.OwnedPath) bool { return have.Path == path.Path }) {
			extra = append(extra, path)
		}
	}
	return sandbox.Env{
		Home: h.home, TempParent: h.tempParent, HelperRoot: h.tempRoot, HelperExe: exe, PID: os.Getpid(),
		ExtraWriteDenies: extra, ExtraFullDenies: slices.Clone(otherAccounts),
	}
}

func discardPlan(plan *sandbox.Plan) {
	if dir := plan.SessionDir(); dir != "" {
		if err := os.RemoveAll(dir); err != nil {
			log.Printf("could not remove session folder: %v", err)
		}
	}
}
