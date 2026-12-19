package sandbox

import "os"

// Prepare runs §7 steps 1 and 2 for one session: it checks the rights,
// canonicalizes the folders, makes the session folders and builds the plan.
// On error nothing is left on disk.
func Prepare(rights Rights, env Env) (*Plan, error) {
	folders, err := Resolve(rights)
	if err != nil {
		return nil, err
	}
	if err := RefuseMoved(rights, folders); err != nil {
		return nil, err
	}
	dirs, err := NewSessionDirs(env.TempParent, env.PID)
	if err != nil {
		return nil, err
	}
	plan, err := buildChecked(folders, rights.Internet, env, dirs)
	if err != nil {
		_ = os.RemoveAll(dirs.Root)
		return nil, err
	}
	return plan, nil
}

func buildChecked(folders []Folder, internet bool, env Env, dirs SessionDirs) (*Plan, error) {
	denies, err := mandatoryDenies(env, dirs)
	if err != nil {
		return nil, err
	}
	if err := refuseProtected(folders, denies); err != nil {
		return nil, err
	}
	return Build(folders, internet, dirs, denies), nil
}
