import { Database } from "bun:sqlite";
import { BedrockError } from "../../error";

export type IssueState = "open" | "fixed";
export interface NewIssue { pebble: string; title: string; description: string; hypothesis: string | null }
export interface Issue extends NewIssue { id: number; state: IssueState; created_at: number; fixed_at: number | null }
export type IssueSummary = Omit<Issue, "description" | "hypothesis">;
export interface IssueFilter { pebbles: string[] | null; state: IssueState | "all"; cursor: number | null }

const pageSize = 100;
const summary = "id, pebble, title, CASE WHEN fixed_at IS NULL THEN 'open' ELSE 'fixed' END AS state, created_at, fixed_at";

export class IssueStore {
  readonly db: Database;
  constructor(path: string, readonly clock: () => number = Date.now) {
    const db = this.db = new Database(path, { create: true });
    try {
      // AUTOINCREMENT: an ID quoted in a commit or a chat must never name another issue.
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=50;
        CREATE TABLE IF NOT EXISTS issues(id INTEGER PRIMARY KEY AUTOINCREMENT, pebble TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, hypothesis TEXT, created_at INTEGER NOT NULL, fixed_at INTEGER);
        CREATE INDEX IF NOT EXISTS issue_pebble ON issues(pebble);
        CREATE INDEX IF NOT EXISTS issue_open_title ON issues(pebble, title) WHERE fixed_at IS NULL;`);
    } catch (error) { db.close(); throw error; }
  }
  /** An identical open report is returned instead of filed twice, so a caller can retry after a lost response. */
  create({ pebble, title, description, hypothesis }: NewIssue): Issue & { created: boolean } {
    const existing = this.db.query<{ id: number }, [string, string, string, string | null]>("SELECT id FROM issues WHERE pebble=? AND title=? AND description=? AND hypothesis IS ? AND fixed_at IS NULL").get(pebble, title, description, hypothesis);
    const id = existing?.id ?? Number(this.db.query("INSERT INTO issues(pebble,title,description,hypothesis,created_at) VALUES(?,?,?,?,?)").run(pebble, title, description, hypothesis, this.clock()).lastInsertRowid);
    return { ...this.get(id)!, created: !existing };
  }
  get(id: number) {
    return this.db.query<Issue, [number]>(`SELECT ${summary}, description, hypothesis FROM issues WHERE id=?`).get(id);
  }
  list({ pebbles, state, cursor }: IssueFilter) {
    const names = pebbles && JSON.stringify(pebbles);
    const issues = this.db.query<IssueSummary, (string | number | null)[]>(`SELECT ${summary} FROM issues
      WHERE (?1 IS NULL OR pebble IN (SELECT value FROM json_each(?1))) AND (?2='all' OR (fixed_at IS NULL)=(?2='open')) AND (?3 IS NULL OR id<?3)
      ORDER BY id DESC LIMIT ${pageSize + 1}`).all(names, state, cursor);
    const more = issues.length > pageSize;
    if (more) issues.pop();
    return { issues, cursor: more ? issues.at(-1)!.id : null };
  }
  /** Pebbles that ever had an issue, including deleted ones. */
  pebbles() { return this.db.query<{ pebble: string }, []>("SELECT DISTINCT pebble FROM issues").all().map(row => row.pebble); }
  fix(id: number) {
    this.db.query("UPDATE issues SET fixed_at=? WHERE id=? AND fixed_at IS NULL").run(this.clock(), id);
    const issue = this.get(id);
    if (!issue) throw new BedrockError("NOT_FOUND", "Issue not found.", "Run bedrock issues --state all to list issues.");
    return issue;
  }
  close() { this.db.close(); }
}

export type IssueRequest =
  | { type: "create"; issue: NewIssue }
  | { type: "list"; filter: IssueFilter }
  | { type: "pebbles" }
  | { type: "get" | "fix"; issue: number };

export function runIssueRequest(store: IssueStore, request: IssueRequest) {
  switch (request.type) {
    case "create": return store.create(request.issue);
    case "list": return store.list(request.filter);
    case "pebbles": return store.pebbles();
    case "get": return store.get(request.issue);
    case "fix": return store.fix(request.issue);
  }
}
