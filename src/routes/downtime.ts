import type { FastifyInstance } from 'fastify';
import sql from 'mssql';
import { pool } from '../db.js';
import { config } from '../config.js';
import { authPreHandler, buildWhere, makeReq, parseAreas, C, DOWN_TYPES, r2, type SqlParam } from '../helpers.js';
import type { OracleRow } from '../db-oracle.js';
import { getOracleHistorical, oracleRowToMssqlFormat } from './ora-util.js';

const v = () => config.view;

// Contains-match for LIKE: escape the wildcard characters so user input is matched literally.
function likeContains(s: string): string {
  return `%${s.replace(/[\\%_[]/g, m => '\\' + m)}%`;
}

// Event filters shared by /events and /detail. Same semantics in both:
// machine / symptom / cause match exactly; lot / die / package match by contains.
type EvtFilters = { machine?: string; symptom?: string; cause?: string; lot_no?: string; die_mask?: string; package_type?: string };

// Appends the event filters to a WHERE clause built by buildWhere().
function withEventFilters(base: { where: string; params: SqlParam[] }, f: EvtFilters): { where: string; params: SqlParam[] } {
  let where = base.where;
  const params = [...base.params];
  const eq = (name: string, col: string, val?: string) => {
    if (!val) return;
    where += ` AND ${col} = @${name}`;
    params.push({ name, type: sql.VarChar, value: val });
  };
  const like = (name: string, col: string, val?: string) => {
    if (!val) return;
    where += ` AND ${col} LIKE @${name} ESCAPE '\\'`;
    params.push({ name, type: sql.VarChar, value: likeContains(val) });
  };
  eq('f_machine', `RTRIM(LTRIM([${C.MID}]))`, f.machine?.trim());
  eq('f_symptom', `[${C.SYM}]`, f.symptom);
  eq('f_cause', `[${C.CAUSE}]`, f.cause);
  like('f_lot', '[lot_no]', f.lot_no);
  like('f_die', '[mpc]', f.die_mask);
  like('f_pkg', '[Package Type]', f.package_type);
  return { where, params };
}

// In-memory equivalent of withEventFilters() for Oracle (ISO/FS) rows.
function oracleMatches(r: OracleRow, f: EvtFilters): boolean {
  const has = (s: unknown, needle: string) => String(s ?? '').toLowerCase().includes(needle.toLowerCase());
  if (f.machine && String(r.machine_id ?? '').trim() !== f.machine.trim()) return false;
  if (f.symptom && r.symptom !== f.symptom) return false;
  if (f.cause && r.cause !== f.cause) return false;
  if (f.lot_no && !has(r.lot_no, f.lot_no)) return false;
  if (f.die_mask && !has(r.die_mask, f.die_mask)) return false;
  if (f.package_type && !has(r.package_type, f.package_type)) return false;
  return true;
}

function pivotMachinesByReason(
  rows: Array<{ code_machine: string; area: string; reason: string; hours: number; cnt?: number }>,
  topN = 30,
): Record<string, unknown>[] {
  const map = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const key = `${r.code_machine}|${r.area}`;
    if (!map.has(key)) map.set(key, { code_machine: r.code_machine, area: r.area, total_hours: 0, total_events: 0 });
    const row = map.get(key)!;
    row[r.reason]    = ((row[r.reason]    as number) || 0) + (r.hours || 0);
    row.total_hours  = ((row.total_hours  as number) || 0) + (r.hours || 0);
    row.total_events = ((row.total_events as number) || 0) + (r.cnt || 0);
  }
  return [...map.values()]
    .sort((a, b) => (b.total_hours as number) - (a.total_hours as number))
    .slice(0, topN);
}

// Bond parameter before/after (job_bondparameter, keyed by id_job) for adjust events.
// Only parameters whose before and after values differ are returned.
const BOND_PARAMS: Array<[string, string]> = [
  ['initial_force', 'Initial Force'], ['contact_force', 'Contact Force'], ['bond_time', 'Bond Time'],
  ['bond_force', 'Bond Force'], ['bond_power', 'Bond Power'], ['scrub', 'Scrub'],
];
type ParamChange = { bond: '1st' | '2nd'; param: string; before: string | null; after: string | null };

function bondChanges(r: Record<string, unknown>): ParamChange[] {
  const out: ParamChange[] = [];
  for (const [bond, suffix] of [['1st', ''], ['2nd', '2']] as const) {
    for (const [key, label] of BOND_PARAMS) {
      const bv = r[key + '_before' + suffix];
      const av = r[key + '_after' + suffix];
      const before = bv == null ? null : String(bv);
      const after = av == null ? null : String(av);
      if (before === after) continue;
      out.push({ bond, param: label, before, after });
    }
  }
  return out;
}

// One query for all adjust events on the page. Returns id_job -> changes (duplicates merged).
async function bondChangesById(rows: any[]): Promise<Map<string, ParamChange[]>> {
  const ids = [...new Set(rows.filter(r => /adjust/i.test(String(r.action ?? ''))).map(r => String(r.id_job ?? '')).filter(Boolean))];
  const result = new Map<string, ParamChange[]>();
  if (ids.length === 0) return result;
  const cols = BOND_PARAMS.flatMap(([k]) => [k + '_before', k + '_after', k + '_before2', k + '_after2']);
  // Old SQL Server (no STRING_SPLIT): query in chunks with escaped N'' literals. Ids come from the DB.
  for (let i = 0; i < ids.length; i += 500) {
    const inList = ids.slice(i, i + 500).map(id => "N'" + id.replace(/'/g, "''") + "'").join(',');
    const rs = await pool.request().query(
      'SELECT id_job, ' + cols.map(c => '[' + c + ']').join(', ') +
      ' FROM job_bondparameter WHERE id_job IN (' + inList + ')');
    for (const r of rs.recordset as any[]) {
      const id = String(r.id_job ?? '');
      const list = result.get(id) ?? [];
      for (const c of bondChanges(r)) {
        if (!list.some(x => x.bond === c.bond && x.param === c.param && x.before === c.before && x.after === c.after)) list.push(c);
      }
      result.set(id, list);
    }
  }
  return result;
}

// TP / WC / Dap size (job_tpwc_data, keyed by id_job) for setup and convert events whose action is "Change TP/WC".
type TpWc = { tp: string | null; wc: string | null; dap: string | null };
const TPWC_JOB_TYPES = new Set(['SETUP', 'SETUP BY OPERATOR', 'CONVERT']);

async function tpwcLookup(rows: any[]): Promise<Map<string, TpWc>> {
  const ids = [...new Set(rows
    .filter(r => TPWC_JOB_TYPES.has(String(r.job_type ?? '')) && /Change TP\/WC/i.test(String(r.action ?? '')))
    .map(r => String(r.id_job ?? '')).filter(Boolean))];
  const result = new Map<string, TpWc>();
  // Chunked literal IN list (SQL Server here has no STRING_SPLIT). Ids come from the DB; quotes are escaped.
  for (let i = 0; i < ids.length; i += 500) {
    const inList = ids.slice(i, i + 500).map(id => "N'" + id.replace(/'/g, "''") + "'").join(',');
    const rs = await pool.request().query(
      'SELECT id_job, tp_value, wc_value, dap_size_value FROM job_tpwc_data WHERE id_job IN (' + inList + ')');
    for (const r of rs.recordset as any[]) {
      result.set(String(r.id_job ?? ''), {
        tp: r.tp_value ?? null, wc: r.wc_value ?? null, dap: r.dap_size_value ?? null,
      });
    }
  }
  return result;
}

export default async function downtimeRoutes(app: FastifyInstance) {

  app.get<{
    Querystring: {
      job_types?: string; start?: string; end?: string;
      areas?: string; shift?: string; reason_col?: string; limit?: string;
      machine?: string; symptom?: string; cause?: string;
      lot_no?: string; die_mask?: string; package_type?: string;
    }
  }>('/api/v1/downtime/detail', { preHandler: authPreHandler }, async (req, reply) => {
    const { job_types, start, end, areas: areasQs, shift, reason_col, machine, symptom, cause, lot_no, die_mask, package_type } = req.query;
    const areaList = parseAreas(areasQs);
    const evtFilters: EvtFilters = { machine, symptom, cause, lot_no, die_mask, package_type };

    // Fetch Oracle data for ISO/FS areas; apply the same event filters in memory
    const oracleRows = getOracleHistorical(areaList, start, end, shift).filter(r => oracleMatches(r, evtFilters));
    const oracleMssqlFormat = oracleRows.map(oracleRowToMssqlFormat);

    const limit   = Math.min(Math.max(parseInt(req.query.limit ?? '20') || 20, 5), 50);
    const { where, params } = withEventFilters(buildWhere({ start, end, areas: areasQs, shift }), evtFilters);
    const reasonC = reason_col === 'des_job' ? C.SYM : C.CAUSE;
    const jtList  = job_types ? job_types.split(',').map(j => j.trim()).filter(Boolean) : [...DOWN_TYPES];
    const jtIn    = jtList.map(j => `'${j}'`).join(', ');

    const [reasonRs, mrRs, shiftRs] = await Promise.all([
      makeReq(params).query(`
        SELECT [${reasonC}] AS reason, COUNT(*) AS cnt,
               SUM(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}]))/60.0 AS hours,
               AVG(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}])) AS avg_repair_min
        FROM ${v()} ${where} AND [${C.JT}] IN (${jtIn})
        AND [${reasonC}] IS NOT NULL AND [${reasonC}] != ''
        GROUP BY [${reasonC}] ORDER BY hours DESC
      `),
      makeReq(params).query(`
        SELECT [${C.MID}] AS code_machine, [${C.AREA}] AS area,
               [${reasonC}] AS reason,
               SUM(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}]))/60.0 AS hours,
               COUNT(*) AS cnt
        FROM ${v()} ${where} AND [${C.JT}] IN (${jtIn})
        AND [${reasonC}] IS NOT NULL AND [${reasonC}] != ''
        GROUP BY [${C.MID}],[${C.AREA}],[${reasonC}]
      `),
      makeReq(params).query(`
        SELECT
          CASE WHEN DATEPART(HOUR,[${C.OPR}]) >= 19
               THEN CAST(DATEADD(DAY,1,CAST([${C.OPR}] AS DATE)) AS NVARCHAR(10))
               ELSE CAST(CAST([${C.OPR}] AS DATE) AS NVARCHAR(10)) END AS day,
          CASE WHEN DATEPART(HOUR,[${C.OPR}]) BETWEEN 7 AND 18 THEN 'Day' ELSE 'Night' END AS shift_name,
          COUNT(*) AS events,
          SUM(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}]))/60.0 AS repair_hrs,
          SUM(ISNULL(Waiting_time,0))/60.0 AS wait_hrs
        FROM ${v()} ${where} AND [${C.JT}] IN (${jtIn})
        GROUP BY
          CASE WHEN DATEPART(HOUR,[${C.OPR}]) >= 19
               THEN CAST(DATEADD(DAY,1,CAST([${C.OPR}] AS DATE)) AS NVARCHAR(10))
               ELSE CAST(CAST([${C.OPR}] AS DATE) AS NVARCHAR(10)) END,
          CASE WHEN DATEPART(HOUR,[${C.OPR}]) BETWEEN 7 AND 18 THEN 'Day' ELSE 'Night' END
        ORDER BY day, shift_name
      `),
    ]);

    // Aggregate Oracle rows by reason (des_job or cause)
    const oracleReasonAgg = new Map<string, { reason: string; cnt: number; hours: number; avg_repair_min: number }>();
    for (const r of oracleRows.filter(r => jtList.includes(r.job_type))) {
      const reasonVal = reason_col === 'des_job' ? r.symptom : r.cause;
      if (!reasonVal) continue;
      const key = reasonVal;
      if (!oracleReasonAgg.has(key)) {
        oracleReasonAgg.set(key, { reason: reasonVal, cnt: 0, hours: 0, avg_repair_min: 0 });
      }
      const row = oracleReasonAgg.get(key)!;
      row.cnt += 1;
      row.hours += r.repair_min / 60;
      row.avg_repair_min += r.repair_min;
    }
    for (const [_, row] of oracleReasonAgg) {
      row.avg_repair_min = row.cnt > 0 ? Math.round(row.avg_repair_min / row.cnt) : 0;
    }

    // Merge reason rows
    const reasonRows = [
      ...(reasonRs.recordset as any[]),
      ...Array.from(oracleReasonAgg.values()),
    ].sort((a, b) => (b.hours || 0) - (a.hours || 0));

    const totalHours  = reasonRows.reduce((s, r) => s + (Number(r.hours) || 0), 0);
    const totalEvents = reasonRows.reduce((s, r) => s + (Number(r.cnt) || 0), 0);
    const avgRepairH  = totalEvents > 0 ? r2(totalHours / totalEvents) : 0;
    const grandTotal  = totalHours || 1;
    let cum = 0;
    const reasons = reasonRows.slice(0, limit).map(r => {
      cum += Number(r.hours) || 0;
      return {
        reason:         String(r.reason),
        count:          Number(r.cnt ?? 0),
        hours:          r2(Number(r.hours)),
        avg_repair_min: Number(r.avg_repair_min ?? 0),
        cumulative_pct: r2(cum / grandTotal * 100),
      };
    });

    // Merge machines by reason (MSSQL + Oracle)
    const oracleMrRows = oracleRows
      .filter(r => jtList.includes(r.job_type))
      .map(r => ({
        code_machine: r.machine_id,
        area: r.area,
        reason: reason_col === 'des_job' ? r.symptom : r.cause,
        hours: r.repair_min / 60,
        cnt: 1,
      }))
      .filter(r => r.reason);

    const mrRows = [
      ...(mrRs.recordset as any[]).map(r => ({
        code_machine: String(r.code_machine ?? ''),
        area: String(r.area ?? ''),
        reason: String(r.reason ?? ''),
        hours: Number(r.hours ?? 0),
        cnt: Number(r.cnt ?? 0),
      })),
      ...oracleMrRows,
    ];
    const machinesByReason = pivotMachinesByReason(mrRows);
    const topMachine  = (machinesByReason[0] as any)?.code_machine ?? '—';
    const topMachineH = r2(Number((machinesByReason[0] as any)?.total_hours ?? 0));

    // Merge shift breakdown (MSSQL + Oracle)
    const oracleShiftAgg = new Map<string, { day: string; shift_name: string; events: number; repair_hrs: number; wait_hrs: number }>();
    for (const r of oracleRows.filter(r => jtList.includes(r.job_type) && r.datex)) {
      const dt = r.datex;
      const hour = dt.getHours();
      const day = hour >= 19
        ? new Date(dt.getTime() + 24 * 3600000).toISOString().split('T')[0]
        : dt.toISOString().split('T')[0];
      const shiftName = (hour >= 7 && hour <= 18) ? 'Day' : 'Night';
      const key = `${day}|${shiftName}`;

      if (!oracleShiftAgg.has(key)) {
        oracleShiftAgg.set(key, { day, shift_name: shiftName, events: 0, repair_hrs: 0, wait_hrs: 0 });
      }
      const row = oracleShiftAgg.get(key)!;
      row.events += 1;
      row.repair_hrs += r.repair_min / 60;
      row.wait_hrs += r.wait_min / 60;
    }

    const dailyShift = [
      ...(shiftRs.recordset as any[]),
      ...Array.from(oracleShiftAgg.values()),
    ].sort((a, b) => {
      const dayCompare = String(a.day).localeCompare(String(b.day));
      if (dayCompare !== 0) return dayCompare;
      const shiftOrder = { 'Day': 0, 'Night': 1 };
      return (shiftOrder[a.shift_name as keyof typeof shiftOrder] ?? 99) - (shiftOrder[b.shift_name as keyof typeof shiftOrder] ?? 99);
    });

    // Per-event averages from the shift breakdown (MSSQL + Oracle), same basis as the Rust kpi.
    const shiftEvents    = dailyShift.reduce((s, r: any) => s + Number(r.events ?? 0), 0);
    const shiftRepairMin = dailyShift.reduce((s, r: any) => s + Number(r.repair_hrs ?? 0) * 60, 0);
    const shiftWaitMin   = dailyShift.reduce((s, r: any) => s + Number(r.wait_hrs ?? 0) * 60, 0);
    const avgRepairMin   = shiftEvents > 0 ? r2(shiftRepairMin / shiftEvents) : 0;
    const avgWaitMin     = shiftEvents > 0 ? r2(shiftWaitMin / shiftEvents) : 0;

    return reply.send({ status: 'ok', data: {
      reason:             reasons,
      machines_by_reason: machinesByReason,
      daily_shift:        dailyShift,
      kpi: {
        total_hours:    r2(totalHours),
        total_events:   totalEvents,
        avg_repair_min: avgRepairMin,
        avg_wait_min:   avgWaitMin,
        avg_repair_h:   avgRepairH,
        top_machine:    topMachine,
        top_machine_h:  topMachineH,
      },
    }});
  });

  // Top N machines by M/C DOWN hours. MSSQL only (no Oracle merge), matching Rust DowntimeRepo::top_machines.
  app.get<{ Querystring: { start?: string; end?: string; areas?: string; shift?: string; limit?: string } }>(
    '/api/v1/downtime/top-machines', { preHandler: authPreHandler }, async (req, reply) => {
      const { start, end, areas, shift } = req.query;
      const limit = Math.min(Math.max(parseInt(req.query.limit ?? '10') || 10, 5), 20);
      const { where, params } = buildWhere({ start, end, areas, shift });
      const rs = await makeReq(params).query(`
        SELECT TOP ${limit} [${C.MID}] AS machine_id, [${C.AREA}] AS area,
               ROUND(CAST(SUM(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}])) AS FLOAT)/60.0, 1) AS down_hours,
               COUNT(*) AS event_count,
               ROUND(CAST(AVG(DATEDIFF(MINUTE,[${C.TECH}],[${C.END}])) AS FLOAT), 0) AS avg_mttr_min
        FROM ${v()} ${where} AND [${C.JT}] = 'M/C DOWN'
        GROUP BY [${C.MID}],[${C.AREA}] ORDER BY down_hours DESC
      `);
      const rows = (rs.recordset as any[]).map(r => ({
        machine_id:   String(r.machine_id ?? ''),
        area:         String(r.area ?? ''),
        down_hours:   Number(r.down_hours ?? 0),
        event_count:  Number(r.event_count ?? 0),
        avg_mttr_min: Number(r.avg_mttr_min ?? 0),
      }));
      return reply.send({ status: 'ok', data: { rows } });
    }
  );

  app.get<{ Querystring: { areas?: string } }>(
    '/api/v1/downtime/machines', { preHandler: authPreHandler }, async (req, reply) => {
      const areaList = parseAreas(req.query.areas);

      // Get Oracle machines with M/C DOWN
      const oracleMachines = getOracleHistorical(areaList, null, null, null)
        .filter(r => r.job_type === 'M/C DOWN')
        .map(r => r.machine_id);
      const oracleMachinesSet = new Set(oracleMachines);

      const clauses  = [`[${C.JT}] = 'M/C DOWN'`];
      const req2     = pool.request();
      if (areaList?.length) {
        const phs = areaList.map((_, i) => `@a_${i}`).join(', ');
        clauses.push(`[${C.AREA}] IN (${phs})`);
        areaList.forEach((a, i) => req2.input(`a_${i}`, sql.VarChar, a));
      }
      const rs = await req2.query(`
        SELECT DISTINCT [${C.MID}] AS machine_id
        FROM ${v()} WHERE ${clauses.join(' AND ')} ORDER BY [${C.MID}]
      `);

      // Merge MSSQL + Oracle machines
      const mssqlMachines = (rs.recordset as any[]).map(r => r.machine_id);
      const allMachines = [...new Set([...mssqlMachines, ...oracleMachines])].sort();

      return reply.send({ status: 'ok', data: { machines: allMachines } });
    }
  );

  app.get<{
    Querystring: {
      job_types?: string; start?: string; end?: string; areas?: string; shift?: string;
      machine?: string; symptom?: string; cause?: string; tech?: string; limit?: string;
      lot_no?: string; die_mask?: string; package_type?: string;
    }
  }>('/api/v1/downtime/events', { preHandler: authPreHandler }, async (req, reply) => {
    const { job_types, start, end, areas, shift, machine, symptom, cause, tech, lot_no, die_mask, package_type } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit ?? '500') || 500, 50), 2000);
    const { where, params } = buildWhere({ start, end, areas, shift });
    const jtList = job_types
      ? job_types.split(',').map(j => j.trim()).filter(Boolean)
      : ['M/C DOWN', 'ENGINEERING DOWN', 'FACILITY DOWN', 'SETUP', 'SETUP BY OPERATOR', 'CONVERT', 'CLEAN MOLD', 'CHANGE CAP', 'PM'];
    const jtIn = jtList.map(j => `'${j}'`).join(', ');

    // Collect filter values once; the same bindings feed both the page query and the real COUNT.
    const extraBinds: Array<[string, string]> = [];
    let extra = `AND [${C.JT}] IN (${jtIn})`;
    if (machine) { extra += ` AND RTRIM(LTRIM([${C.MID}])) = @evt_machine`; extraBinds.push(['evt_machine', machine]); }
    if (symptom) { extra += ` AND [${C.SYM}] = @evt_symptom`;               extraBinds.push(['evt_symptom', symptom]); }
    if (cause)   { extra += ` AND [${C.CAUSE}] = @evt_cause`;                extraBinds.push(['evt_cause', cause]); }
    if (tech)    { extra += ` AND ISNULL(by_perform,by_ack) = @evt_tech`;    extraBinds.push(['evt_tech', tech]); }
    // lot / die / package: contains-match (LIKE), not exact
    if (lot_no)       { extra += ` AND [lot_no] LIKE @evt_lot ESCAPE '\\'`;         extraBinds.push(['evt_lot', likeContains(lot_no)]); }
    if (die_mask)     { extra += ` AND [mpc] LIKE @evt_die ESCAPE '\\'`;            extraBinds.push(['evt_die', likeContains(die_mask)]); }
    if (package_type) { extra += ` AND [Package Type] LIKE @evt_pkg ESCAPE '\\'`;   extraBinds.push(['evt_pkg', likeContains(package_type)]); }

    const bindEvents = () => {
      const r = makeReq(params);
      extraBinds.forEach(([name, val]) => r.input(name, sql.VarChar, val));
      return r;
    };
    const rs = await bindEvents().query(`
      SELECT TOP ${limit}
        [${C.OPR}]   AS event_time,
        [${C.MID}]   AS machine_id,
        [${C.AREA}]  AS area,
        [${C.JT}]    AS job_type,
        [${C.SYM}]   AS symptom,
        [${C.CAUSE}] AS cause,
        ISNULL(by_perform,by_ack) AS tech,
        ISNULL(Waiting_time,0) AS wait_min,
        DATEDIFF(MINUTE,[${C.TECH}],[${C.END}]) AS repair_min,
        [mpc] AS die_mask, [lot_no] AS lot_no, [Package Type] AS package_type,
        [id_job] AS id_job, [action] AS action
      FROM ${v()} ${where} ${extra}
      ORDER BY [${C.OPR}] DESC
    `);

    const rawRows = rs.recordset as any[];
    const changesById = await bondChangesById(rawRows);
    const tpwcById = await tpwcLookup(rawRows);
    const events = rawRows.map(r => ({
      event_time:   r.event_time instanceof Date ? r.event_time.toISOString() : '',
      machine_id:   String(r.machine_id ?? ''),
      area:         String(r.area ?? ''),
      job_type:     String(r.job_type ?? ''),
      symptom:      r.symptom    != null ? String(r.symptom)    : '',
      cause:        r.cause      != null ? String(r.cause)      : '',
      tech:         r.tech       != null ? String(r.tech)       : '',
      wait_min:     Number(r.wait_min ?? 0),
      repair_min:   Number(r.repair_min ?? 0),
      die_mask:     r.die_mask     != null ? String(r.die_mask)     : '',
      lot_no:       r.lot_no       != null ? String(r.lot_no)       : '',
      package_type: r.package_type != null ? String(r.package_type) : '',
      action:       String(r.action ?? ''),
      param_changes: changesById.get(String(r.id_job ?? '')) ?? [],
      tpwc: tpwcById.get(String(r.id_job ?? '')) ?? null,
    }));

    // `total` is the real match count, not the number of rows returned (which is capped by `limit`).
    const cntRs = await bindEvents().query(`SELECT COUNT(*) AS n FROM ${v()} ${where} ${extra}`);
    const total = Number((cntRs.recordset as any[])[0]?.n ?? 0);

    return reply.send({ status: 'ok', data: { events, total, limit, truncated: total > events.length } });
  });
}
