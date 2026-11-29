export const MESSAGES = {
  labels: {
    free: "[FREE]",
    occupied: "[OCCUPIED]",
    protected: "[PROTECTED]",
    refused: "[REFUSED]",
    released: "[RELEASED]",
    declined: "[DECLINED]",
    restarted: "[RESTARTED]",
    failed: "[FAILED]",
    invisible: "[INVISIBLE]",
    unverifiable: "[UNVERIFIABLE]",
    hostOccupied: "[HOST-OCCUPIED]",
  },
  portFree: (port: number) => `Port ${port} is free.`,
  protectedSkipped: (port: number) => `Port ${port} is protected by .reclaimignore or config — skipped.`,
  noMatchingListener: (pattern: string) => `No listening process matches '${pattern}'.`,
} as const;
