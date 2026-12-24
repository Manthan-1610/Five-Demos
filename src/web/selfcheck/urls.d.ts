/** Vite asset imports: the URL of a separately served file, never inlined. */
declare module "*?url&no-inline" {
  const url: string;
  export default url;
}
