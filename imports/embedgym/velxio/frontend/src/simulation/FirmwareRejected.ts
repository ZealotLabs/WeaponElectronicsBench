/** A grading failure caused by the firmware: a part or peripheral model refused what it did, or it never started. */
export class FirmwareRejected extends Error {}

export const REJECTED = 'simulated hardware rejected the firmware\'s operation';
