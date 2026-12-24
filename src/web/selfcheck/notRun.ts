/** Thrown when something could not be measured, as opposed to having failed. */
export class NotRun extends Error {
  override readonly name = "NotRun";
}
