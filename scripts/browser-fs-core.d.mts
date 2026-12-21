export interface FsRoots {
  work?: string
  runtime?: string
}
export function createRoots(options: { workRoot?: string; runtimeRoot?: string }): FsRoots
export function handleFsRequest(req: unknown, res: unknown, roots: FsRoots): Promise<boolean>
