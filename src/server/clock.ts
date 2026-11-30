/** Injectable time source, so token-health windows and leases are testable. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();
