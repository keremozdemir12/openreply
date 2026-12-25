"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useState } from 'react';

type Account = { id: string; username: string; provider: 'META' | 'ZERNIO' };
type Report = { problems: string[]; campaigns: number; comparedComments: number; matchedComments: number };

async function call<T>(query: string, init?: RequestInit): Promise<T> {
  const result = await (await fetch(`/api/zernio/switch${query}`, { cache: 'no-store', ...init })).json();
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/**
 * Moves a directly connected account to Zernio and back, keeping its campaigns.
 * The list comes from our own database, so moving back works while Zernio is down.
 */
export function ZernioSwitch() {
  const { t } = useI18n();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [reports, setReports] = useState<Record<string, Report>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    call<{ accounts: Account[] }>('').then(d => setAccounts(d.accounts)).catch(e => setError(e.message));
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : t("Could not update connection.")); }
    finally { setBusy(false); }
  }
  const check = (id: string) => run(async () => {
    const report = await call<Report>(`?accountId=${encodeURIComponent(id)}`);
    setReports(r => ({ ...r, [id]: report }));
  });
  const move = (id: string, provider: Account['provider']) => run(async () => {
    await call('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: id, provider }) });
    window.location.reload();
  });

  if (!accounts.length && !error) return null;
  const button = "rounded-lg border border-zernio-border bg-white px-3 py-2 disabled:opacity-50";
  return (
    <div className="mt-5 space-y-3 border-t border-zernio-border pt-4 text-sm">
      <h3 className="font-medium">{t("Move an account, keeping its campaigns")}</h3>
      {error && <p role="alert" className="rounded border border-error/30 bg-white p-3 text-error">{error}</p>}
      {accounts.map(a => {
        const report = reports[a.id];
        return <div key={a.id} className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>@{a.username} · {a.provider === 'META' ? t("Runs on Meta") : t("Runs on Zernio")}</span>
            {a.provider === 'ZERNIO'
              ? <button disabled={busy} onClick={() => void move(a.id, 'META')} className={button}>{busy ? t("Moving…") : t("Move back to Meta")}</button>
              : report && !report.problems.length
                ? <button disabled={busy} onClick={() => void move(a.id, 'ZERNIO')} className={button}>{busy ? t("Moving…") : t("Move to Zernio")}</button>
                : <button disabled={busy} onClick={() => void check(a.id)} className={button}>{busy ? t("Checking…") : t("Check before moving")}</button>}
          </div>
          {report && <div role="status" className="space-y-1 text-xs leading-5">
            <p>{t("Active campaigns")}: {report.campaigns} · {t("Matching comments")}: {report.matchedComments}/{report.comparedComments}</p>
            {report.problems.length ? report.problems.map(p => <p key={p} className="text-error">{p}</p>) : <p>{t("Ready to move. Nothing has changed yet.")}</p>}
          </div>}
        </div>;
      })}
    </div>
  );
}
