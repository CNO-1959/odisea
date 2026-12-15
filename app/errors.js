// Errors every storage backend throws, so the rest of the app need not know which one it uses.

/** The file is not the version we loaded (or exists when it should be new, or is gone). */
export class ConflictError extends Error {
  constructor(message = 'The file was changed elsewhere') { super(message); this.name = 'ConflictError'; }
}
/** The storage cannot be reached right now; trying again later should work. */
export class OfflineError extends Error {
  constructor(message = 'No connection') { super(message); this.name = 'OfflineError'; }
}
/** Permission to the folder or the Dropbox sign-in is gone; the user has to act. */
export class AuthError extends Error {
  constructor(message = 'Access is needed again') { super(message); this.name = 'AuthError'; }
}
