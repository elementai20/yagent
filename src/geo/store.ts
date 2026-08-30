import fs from 'fs/promises';
import path from 'path';
import { ownedDir, type Owner } from '../owner.js';
import type { GeoReport } from './types.js';

// GEO reports live as data under the workspace (files-as-truth), mirroring
// .rooms/ — one JSON file per report. NOTE: the workspace is ephemeral on
// Zeabur, so these runtime reports are wiped on redeploy; durable artifacts
// (question set, profile, dogfood markdown) live in knowledge/geo/ (in git).
function reportPath(id: string, owner: Owner) {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return ownedDir('.geo', owner, `${safe}.json`);
}

export async function saveReport(report: GeoReport, owner: Owner): Promise<void> {
  const p = reportPath(report.id, owner);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(report, null, 2));
}

export async function loadReport(id: string, owner: Owner): Promise<GeoReport | null> {
  try {
    const raw = await fs.readFile(reportPath(id, owner), 'utf8');
    return JSON.parse(raw) as GeoReport;
  } catch {
    return null;
  }
}

/** All reports, newest first (for the deliverable-pane history list). */
export async function listReports(owner: Owner): Promise<GeoReport[]> {
  try {
    const dir = ownedDir('.geo', owner);
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    const reports: GeoReport[] = [];
    for (const f of files) {
      const r = await loadReport(f.replace(/\.json$/, ''), owner);
      if (r) reports.push(r);
    }
    return reports.sort((a, b) => b.ts - a.ts);
  } catch {
    return [];
  }
}
