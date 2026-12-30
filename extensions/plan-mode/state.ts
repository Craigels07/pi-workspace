// Whether plan mode is on. Pi loads each extension with its own copy of this file, so the state is kept
// here for all of them. extensions/safety then gives commands a read-only project.
const key = Symbol.for("pi-workspace.plan-mode");
type Shared = { [key]?: boolean };

export const planning = (): boolean => (globalThis as Shared)[key] === true;
export const setPlanning = (on: boolean) => void ((globalThis as Shared)[key] = on);
