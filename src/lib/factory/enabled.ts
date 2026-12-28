import "server-only";

/** Whether this deployment has the factory. Off, saved maps are kept but no board follows one. */
export function factoryEnabled(): boolean {
  return process.env.FORMIC_FACTORY === "on";
}
