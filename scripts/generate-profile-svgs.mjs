import fs from 'node:fs/promises';
import path from 'node:path';
import { execSync } from 'node:child_process';

const USERNAME = 'daymanondev';
const ASSETS_DIR = path.resolve(process.cwd(), 'assets');
const META_PATH = path.join(ASSETS_DIR, 'stats-meta.json');

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtNum(n) {
  return new Intl.NumberFormat('en-US').format(n);
}

function getToken() {
  if (process.env.GITHUB_TOKEN) {
    return process.env.GITHUB_TOKEN.trim();
  }
  if (process.env.CI === 'true') {
    throw new Error('GITHUB_TOKEN is required in CI.');
  }
  return execSync('gh auth token', { encoding: 'utf8' }).trim();
}

async function fetchStats(token) {
  const query = `
    query($login: String!) {
      user(login: $login) {
        createdAt
        contributionsCollection {
          totalCommitContributions
          restrictedContributionsCount
          totalPullRequestContributions
          totalIssueContributions
          totalRepositoryContributions
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'daymanondev-profile-generator',
    },
    body: JSON.stringify({ query, variables: { login: USERNAME } }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GraphQL error ${res.status}: ${body}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL returned errors: ${JSON.stringify(json.errors)}`);
  }

  const user = json.data?.user;
  if (!user) {
    throw new Error(`User ${USERNAME} not found.`);
  }
  return user;
}

function computeMetrics(user) {
  const cc = user.contributionsCollection;
  const calendar = cc.contributionCalendar;
  const allDays = calendar.weeks
    .flatMap((w) => w.contributionDays)
    .sort((a, b) => a.date.localeCompare(b.date));

  const totalDays = allDays.length;
  const activeDays = allDays.filter((d) => d.contributionCount > 0).length;

  let longestStreak = 0;
  let running = 0;
  let peakDay = 0;
  let peakDayDate = '';

  for (const d of allDays) {
    if (d.contributionCount > peakDay) {
      peakDay = d.contributionCount;
      peakDayDate = d.date;
    }
    if (d.contributionCount > 0) {
      running += 1;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  // Current streak ending today or yesterday (if today is 0 so far)
  let currentStreak = 0;
  for (let i = allDays.length - 1; i >= 0; i -= 1) {
    if (allDays[i].contributionCount > 0) {
      currentStreak += 1;
    } else if (i === allDays.length - 1) {
      // Allow today to still have 0 commits
      continue;
    } else {
      break;
    }
  }

  const weeksRaw = calendar.weeks.slice(-52);
  const weeklyTotals = weeksRaw.map((w) => ({
    startDate: w.contributionDays[0]?.date ?? '',
    total: w.contributionDays.reduce((sum, d) => sum + d.contributionCount, 0),
  }));

  const peakWeekVal = Math.max(...weeklyTotals.map((w) => w.total), 0);
  const peakWeekIndex = weeklyTotals.findIndex((w) => w.total === peakWeekVal);
  const sum52 = weeklyTotals.reduce((sum, w) => sum + w.total, 0);
  const weeklyAvg = Math.round(sum52 / Math.max(weeklyTotals.length, 1));
  const sinceYear = new Date(user.createdAt).getUTCFullYear();

  return {
    totalContributions: calendar.totalContributions,
    totalCommitContributions: cc.totalCommitContributions,
    restrictedContributionsCount: cc.restrictedContributionsCount,
    totalPRs: cc.totalPullRequestContributions,
    totalIssues: cc.totalIssueContributions,
    reposTouched: cc.totalRepositoryContributions,
    totalDays,
    activeDays,
    longestStreak,
    currentStreak,
    peakDay,
    peakDayDate,
    peakWeekVal,
    peakWeekIndex,
    weeklyAvg,
    weeklyTotals,
    sinceYear,
  };
}

/**
 * Monotone cubic interpolation (Fritsch-Carlson) so smoothed chart paths
 * never overshoot below 0 or create artificial spikes.
 */
function buildSmoothPath(points) {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;

  const dx = [];
  const dy = [];
  const m = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx.push(points[i + 1].x - points[i].x);
    dy.push(points[i + 1].y - points[i].y);
    m.push(dy[i] / dx[i]);
  }

  const tangents = [m[0]];
  for (let i = 1; i < n - 1; i += 1) {
    if (m[i - 1] * m[i] <= 0) {
      tangents.push(0);
    } else {
      tangents.push((m[i - 1] + m[i]) / 2);
    }
  }
  tangents.push(m[n - 2]);

  for (let i = 0; i < n - 1; i += 1) {
    if (m[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / m[i];
      const b = tangents[i + 1] / m[i];
      const s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        tangents[i] = t * a * m[i];
        tangents[i + 1] = t * b * m[i];
      }
    }
  }

  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const h = dx[i] / 3;
    const cp1x = points[i].x + h;
    const cp1y = points[i].y + tangents[i] * h;
    const cp2x = points[i + 1].x - h;
    const cp2y = points[i + 1].y - tangents[i + 1] * h;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`;
  }
  return d;
}

const THEMES = {
  dark: {
    bg: '#0d1117',
    bgHeader: '#161b22',
    cardBg: '#121821',
    cardBorder: '#263041',
    border: '#30363d',
    divider: '#21262d',
    dotGrid: '#212a36',
    textPrimary: '#f0f6fc',
    textSecondary: '#c9d1d9',
    textMuted: '#8b949e',
    accentGreen: '#3fb950',
    accentGreenBright: '#56d364',
    accentCyan: '#58a6ff',
    accentPurple: '#a371f7',
    pillBg: '#1c2330',
    pillBorder: '#303d52',
    gridLine: '#212833',
    chartStrokeA: '#3fb950',
    chartStrokeB: '#58a6ff',
    chartFillTop: '#3fb950',
    chartFillOpacityTop: '0.32',
    chartFillMid: '#58a6ff',
    chartFillOpacityMid: '0.10',
    chartFillBottom: '#0d1117',
    peakLabelBg: '#162332',
    peakLabelBorder: '#388bfd',
    glowOpacity: '0.28',
  },
  light: {
    bg: '#ffffff',
    bgHeader: '#f6f8fa',
    cardBg: '#f6f8fa',
    cardBorder: '#d8dee4',
    border: '#d0d7de',
    divider: '#e5e9ef',
    dotGrid: '#e3e8ee',
    textPrimary: '#1f2328',
    textSecondary: '#32383f',
    textMuted: '#59636e',
    accentGreen: '#1a7f37',
    accentGreenBright: '#2da44e',
    accentCyan: '#0969da',
    accentPurple: '#8250df',
    pillBg: '#eef2f6',
    pillBorder: '#d0d7de',
    gridLine: '#e6eaef',
    chartStrokeA: '#1a7f37',
    chartStrokeB: '#0969da',
    chartFillTop: '#1a7f37',
    chartFillOpacityTop: '0.22',
    chartFillMid: '#0969da',
    chartFillOpacityMid: '0.07',
    chartFillBottom: '#ffffff',
    peakLabelBg: '#ddf4ff',
    peakLabelBorder: '#0969da',
    glowOpacity: '0.20',
  },
};

function renderHeroSvg(metrics, mode) {
  const t = THEMES[mode];
  const uid = `hero-${mode}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 264" width="880" height="264" role="img" aria-label="${escapeXml(`Dung Pham (@${USERNAME}) — Systems & Product Engineer`)}">
  <defs>
    <linearGradient id="${uid}-accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${t.accentGreen}"/>
      <stop offset="55%" stop-color="${t.accentCyan}"/>
      <stop offset="100%" stop-color="${t.accentPurple}"/>
    </linearGradient>
    <linearGradient id="${uid}-glow" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${t.accentCyan}" stop-opacity="${mode === 'dark' ? '0.09' : '0.05'}"/>
      <stop offset="100%" stop-color="${t.accentGreen}" stop-opacity="${mode === 'dark' ? '0.06' : '0.03'}"/>
    </linearGradient>
    <pattern id="${uid}-dots" x="0" y="0" width="22" height="22" patternUnits="userSpaceOnUse">
      <circle cx="1.5" cy="1.5" r="1" fill="${t.dotGrid}" opacity="${mode === 'dark' ? '0.65' : '0.75'}"/>
    </pattern>
    <clipPath id="${uid}-clip">
      <rect x="1" y="1" width="878" height="262" rx="14"/>
    </clipPath>
  </defs>
  <style>
    .sans { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
    .mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }
    @keyframes blink {
      0%, 49% { opacity: 1; }
      50%, 100% { opacity: 0; }
    }
    .pulse-dot { animation: pulse 2.2s ease-in-out infinite; }
    .cursor-blink { animation: blink 1.1s step-end infinite; }
  </style>

  <!-- Outer frame -->
  <rect x="1" y="1" width="878" height="262" rx="14" fill="${t.bg}" stroke="${t.border}" stroke-width="1"/>

  <g clip-path="url(#${uid}-clip)">
    <!-- Subtle dot grid & ambient corner gradient -->
    <rect x="1" y="39" width="878" height="224" fill="url(#${uid}-dots)"/>
    <rect x="1" y="39" width="878" height="224" fill="url(#${uid}-glow)"/>

    <!-- Window title bar -->
    <rect x="0" y="0" width="880" height="39" fill="${t.bgHeader}"/>
    <line x1="0" y1="39" x2="880" y2="39" stroke="${t.border}" stroke-width="1"/>
    <!-- Top gradient accent line -->
    <rect x="0" y="0" width="880" height="3" fill="url(#${uid}-accent)"/>

    <!-- macOS window dots -->
    <circle cx="24" cy="20" r="5.5" fill="#ff5f56"/>
    <circle cx="42" cy="20" r="5.5" fill="#ffbd2e"/>
    <circle cx="60" cy="20" r="5.5" fill="#27c93f"/>
    <text x="440" y="24" text-anchor="middle" class="mono" font-size="11.5" fill="${t.textMuted}">${escapeXml(`dung@${USERNAME} — zsh`)}</text>

    <!-- Right status hint in title bar -->
    <text x="854" y="24" text-anchor="end" class="mono" font-size="10.5" fill="${t.textMuted}">Vietnam · UTC+7</text>
  </g>

  <!-- LEFT PANEL: Identity & Terminal Spec -->
  <text x="34" y="72" class="mono" font-size="12" font-weight="600" fill="${t.accentGreen}">$</text>
  <text x="47" y="72" class="mono" font-size="12" fill="${t.textMuted}">whoami --showcase</text>

  <text x="34" y="114" class="sans" font-size="38" font-weight="800" letter-spacing="-0.8" fill="${t.textPrimary}">Dung Pham</text>

  <!-- @handle pill -->
  <rect x="256" y="90" width="114" height="24" rx="12" fill="${t.pillBg}" stroke="${t.pillBorder}" stroke-width="1"/>
  <text x="313" y="106" text-anchor="middle" class="mono" font-size="11.5" font-weight="600" fill="${t.accentCyan}">@${escapeXml(USERNAME)}</text>

  <!-- Subtitle -->
  <text x="34" y="142" class="sans" font-size="16" font-weight="600" fill="${t.accentCyan}">${escapeXml('Systems & Product Engineer')}</text>

  <!-- Subtle divider -->
  <line x1="34" y1="162" x2="544" y2="162" stroke="${t.divider}" stroke-width="1"/>

  <!-- Terminal spec rows -->
  <text x="34" y="188" class="mono" font-size="12.5" fill="${t.textMuted}">focus</text>
  <text x="92" y="188" class="mono" font-size="12.5" fill="${t.accentGreen}">:</text>
  <text x="108" y="188" class="mono" font-size="12.5" fill="${t.textSecondary}">${escapeXml('AI Agent Orchestration · Native Mobile · Full-Stack')}</text>

  <text x="34" y="213" class="mono" font-size="12.5" fill="${t.textMuted}">stack</text>
  <text x="92" y="213" class="mono" font-size="12.5" fill="${t.accentGreen}">:</text>
  <text x="108" y="213" class="mono" font-size="12.5" fill="${t.textSecondary}">${escapeXml('TypeScript · Swift · Kotlin · Go · Rust · Python')}</text>

  <text x="34" y="238" class="mono" font-size="12.5" fill="${t.textMuted}">status</text>
  <text x="92" y="238" class="mono" font-size="12.5" fill="${t.accentGreen}">:</text>
  <circle cx="114" cy="233.5" r="4" fill="${t.accentGreenBright}" class="pulse-dot"/>
  <text x="126" y="238" class="mono" font-size="12.5" font-weight="600" fill="${t.accentGreenBright}">${escapeXml('Open to Senior Roles & Freelance')}<tspan class="cursor-blink" fill="${t.accentCyan}"> _</tspan></text>

  <!-- RIGHT PANEL: Live Telemetry HUD Card -->
  <rect x="576" y="56" width="272" height="190" rx="12" fill="${t.cardBg}" stroke="${t.cardBorder}" stroke-width="1"/>
  <text x="596" y="79" class="mono" font-size="10.5" font-weight="700" letter-spacing="1" fill="${t.textMuted}">LIVE TELEMETRY // 1Y</text>
  <circle cx="826" cy="75" r="3.5" fill="${t.accentGreenBright}" class="pulse-dot"/>
  <line x1="576" y1="90" x2="848" y2="90" stroke="${t.divider}" stroke-width="1"/>

  <!-- Big Total Metric -->
  <text x="596" y="132" class="sans" font-size="38" font-weight="800" letter-spacing="-1" fill="${t.textPrimary}">${escapeXml(fmtNum(metrics.totalContributions))}</text>
  <text x="596" y="152" class="sans" font-size="11.5" fill="${t.textMuted}">${escapeXml('Total Contributions · Past Year')}</text>

  <!-- 2x2 Mini Stats Grid -->
  <line x1="576" y1="166" x2="848" y2="166" stroke="${t.divider}" stroke-width="1"/>
  <line x1="712" y1="166" x2="712" y2="246" stroke="${t.divider}" stroke-width="1"/>
  <line x1="576" y1="206" x2="848" y2="206" stroke="${t.divider}" stroke-width="1"/>

  <text x="596" y="182" class="mono" font-size="9.5" fill="${t.textMuted}">PULL REQUESTS</text>
  <text x="596" y="198" class="mono" font-size="14" font-weight="700" fill="${t.textPrimary}">${escapeXml(fmtNum(metrics.totalPRs))}</text>

  <text x="728" y="182" class="mono" font-size="9.5" fill="${t.textMuted}">ACTIVE DAYS</text>
  <text x="728" y="198" class="mono" font-size="14" font-weight="700" fill="${t.accentGreenBright}">${escapeXml(`${metrics.activeDays}/${metrics.totalDays}`)}</text>

  <text x="596" y="222" class="mono" font-size="9.5" fill="${t.textMuted}">MAX STREAK</text>
  <text x="596" y="238" class="mono" font-size="14" font-weight="700" fill="${t.accentCyan}">${escapeXml(`${metrics.longestStreak} days`)}</text>

  <text x="728" y="222" class="mono" font-size="9.5" fill="${t.textMuted}">SHIPPING SINCE</text>
  <text x="728" y="238" class="mono" font-size="14" font-weight="700" fill="${t.textPrimary}">${escapeXml(String(metrics.sinceYear))}</text>
</svg>
`;
}

function renderVelocitySvg(metrics, mode) {
  const t = THEMES[mode];
  const uid = `vel-${mode}`;

  const plotX = 54;
  const plotW = 794;
  const plotTop = 86;
  const plotH = 106;
  const plotBottom = plotTop + plotH;

  const rawMax = Math.max(metrics.peakWeekVal, 10);
  const step = Math.max(10, Math.ceil(rawMax / 3 / 10) * 10);
  const yMax = step * 3;

  const weeks = metrics.weeklyTotals;
  const count = Math.max(weeks.length, 2);
  const points = weeks.map((w, i) => ({
    x: plotX + (i / (count - 1)) * plotW,
    y: plotBottom - (w.total / yMax) * plotH,
    total: w.total,
    startDate: w.startDate,
  }));

  const linePath = buildSmoothPath(points);
  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(2)} ${plotBottom.toFixed(2)} L ${points[0].x.toFixed(2)} ${plotBottom.toFixed(2)} Z`;

  // Horizontal gridlines & Y ticks
  const gridSvg = [0, 1, 2, 3]
    .map((idx) => {
      const val = step * idx;
      const y = plotBottom - (val / yMax) * plotH;
      return `
        <line x1="${plotX}" y1="${y.toFixed(1)}" x2="${(plotX + plotW).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${t.gridLine}" stroke-width="1" stroke-dasharray="${idx === 0 ? 'none' : '3 4'}"/>
        <text x="${plotX - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="mono" font-size="10.5" fill="${t.textMuted}">${escapeXml(String(val))}</text>
      `;
    })
    .join('');

  // Month labels along X-axis
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let lastMonth = -1;
  let lastLabelX = -100;
  const monthLabels = [];

  for (let i = 0; i < points.length; i += 1) {
    const dt = points[i].startDate;
    if (!dt) continue;
    const monthIdx = Number(dt.slice(5, 7)) - 1;
    if (monthIdx !== lastMonth) {
      lastMonth = monthIdx;
      const x = points[i].x;
      if (x - lastLabelX >= 48 && x <= plotX + plotW - 14) {
        monthLabels.push(
          `<text x="${x.toFixed(1)}" y="${plotBottom + 18}" class="mono" font-size="10.5" fill="${t.textMuted}">${escapeXml(monthNames[monthIdx])}</text>`
        );
        lastLabelX = x;
      }
    }
  }

  // Peak week marker & label box
  const peakPt = points[Math.max(0, metrics.peakWeekIndex)];
  const peakText = `peak ${fmtNum(metrics.peakWeekVal)}/wk`;
  const peakPillW = Math.max(98, peakText.length * 6.7 + 18);
  const peakPillH = 21;
  let peakBoxX = peakPt.x - peakPillW / 2;
  if (peakBoxX < plotX + 4) peakBoxX = plotX + 4;
  if (peakBoxX + peakPillW > plotX + plotW - 4) peakBoxX = plotX + plotW - peakPillW - 4;
  const peakBoxY = Math.max(52, peakPt.y - 34);

  // Summary badge text top-right
  const summaryText = `${fmtNum(metrics.totalContributions)} total · peak ${fmtNum(metrics.peakWeekVal)}/wk · avg ${fmtNum(metrics.weeklyAvg)}/wk`;
  const summaryW = Math.max(265, summaryText.length * 6.8 + 28);
  const summaryX = 852 - summaryW;

  // Bottom 4 stat pills
  const bottomCards = [
    { label: 'PEAK DAY', value: `${fmtNum(metrics.peakDay)} commits`, color: t.accentGreenBright },
    { label: 'ACTIVE DAYS', value: `${metrics.activeDays} / ${metrics.totalDays}`, color: t.textPrimary },
    { label: 'LONGEST STREAK', value: `${metrics.longestStreak} days`, color: t.accentCyan },
    { label: 'REPOS TOUCHED', value: `${metrics.reposTouched} repos`, color: t.textPrimary },
  ];

  const cardW = 196;
  const cardGap = 13;
  const cardStartX = 28;
  const bottomSvg = bottomCards
    .map((c, idx) => {
      const cx = cardStartX + idx * (cardW + cardGap);
      return `
        <rect x="${cx}" y="224" width="${cardW}" height="32" rx="8" fill="${t.cardBg}" stroke="${t.cardBorder}" stroke-width="1"/>
        <text x="${cx + 12}" y="244" class="mono" font-size="9.5" font-weight="600" fill="${t.textMuted}">${escapeXml(c.label)}</text>
        <text x="${cx + cardW - 12}" y="244" text-anchor="end" class="mono" font-size="11.5" font-weight="700" fill="${c.color}">${escapeXml(c.value)}</text>
      `;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 268" width="880" height="268" role="img" aria-label="${escapeXml(`Commit Velocity — ${fmtNum(metrics.totalContributions)} contributions in the last 52 weeks`)}">
  <defs>
    <linearGradient id="${uid}-accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${t.chartStrokeA}"/>
      <stop offset="100%" stop-color="${t.chartStrokeB}"/>
    </linearGradient>
    <linearGradient id="${uid}-stroke" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${t.chartStrokeA}"/>
      <stop offset="55%" stop-color="${t.accentGreenBright}"/>
      <stop offset="100%" stop-color="${t.chartStrokeB}"/>
    </linearGradient>
    <linearGradient id="${uid}-fill" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${t.chartFillTop}" stop-opacity="${t.chartFillOpacityTop}"/>
      <stop offset="55%" stop-color="${t.chartFillMid}" stop-opacity="${t.chartFillOpacityMid}"/>
      <stop offset="100%" stop-color="${t.chartFillBottom}" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="${uid}-clip">
      <rect x="1" y="1" width="878" height="266" rx="14"/>
    </clipPath>
  </defs>
  <style>
    .mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
  </style>

  <!-- Outer card -->
  <rect x="1" y="1" width="878" height="266" rx="14" fill="${t.bg}" stroke="${t.border}" stroke-width="1"/>
  <g clip-path="url(#${uid}-clip)">
    <rect x="0" y="0" width="880" height="3" fill="url(#${uid}-accent)"/>
  </g>

  <!-- Header row -->
  <circle cx="34" cy="29" r="4" fill="${t.accentGreenBright}"/>
  <text x="46" y="33" class="mono" font-size="11.5" font-weight="700" letter-spacing="0.8" fill="${t.textPrimary}">COMMIT VELOCITY · LAST 52 WEEKS</text>

  <rect x="${summaryX.toFixed(1)}" y="17" width="${summaryW.toFixed(1)}" height="24" rx="12" fill="${t.pillBg}" stroke="${t.pillBorder}" stroke-width="1"/>
  <text x="${(summaryX + summaryW / 2).toFixed(1)}" y="33" text-anchor="middle" class="mono" font-size="10.5" fill="${t.textSecondary}">${escapeXml(summaryText)}</text>

  <!-- Gridlines & Y labels -->
  ${gridSvg}

  <!-- Area & smooth line -->
  <path d="${areaPath}" fill="url(#${uid}-fill)"/>
  <path d="${linePath}" fill="none" stroke="url(#${uid}-stroke)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>

  <!-- Peak highlight dot & pill -->
  <circle cx="${peakPt.x.toFixed(2)}" cy="${peakPt.y.toFixed(2)}" r="9" fill="${t.accentCyan}" opacity="${t.glowOpacity}"/>
  <circle cx="${peakPt.x.toFixed(2)}" cy="${peakPt.y.toFixed(2)}" r="4" fill="${t.bg}" stroke="${t.accentCyan}" stroke-width="2"/>
  <rect x="${peakBoxX.toFixed(1)}" y="${peakBoxY.toFixed(1)}" width="${peakPillW}" height="${peakPillH}" rx="6" fill="${t.peakLabelBg}" stroke="${t.peakLabelBorder}" stroke-width="1"/>
  <text x="${(peakBoxX + peakPillW / 2).toFixed(1)}" y="${(peakBoxY + 14).toFixed(1)}" text-anchor="middle" class="mono" font-size="10" font-weight="700" fill="${t.accentCyan}">${escapeXml(peakText)}</text>

  <!-- Month labels -->
  ${monthLabels.join('\n  ')}

  <!-- Bottom stat callouts -->
  ${bottomSvg}
</svg>
`;
}

async function readPrevMeta() {
  try {
    const raw = await fs.readFile(META_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  const token = getToken();
  const user = await fetchStats(token);
  const metrics = computeMetrics(user);
  const prevMeta = await readPrevMeta();

  console.log(
    `Fetched @${USERNAME}: total=${metrics.totalContributions}, publicCommits=${metrics.totalCommitContributions}, restricted=${metrics.restrictedContributionsCount}, prs=${metrics.totalPRs}, activeDays=${metrics.activeDays}/${metrics.totalDays}, maxStreak=${metrics.longestStreak}d, peakWeek=${metrics.peakWeekVal}, peakDay=${metrics.peakDay}`
  );

  // Safeguard: never let a public-only CI GITHUB_TOKEN overwrite private-inclusive stats.
  if (
    process.env.CI === 'true' &&
    prevMeta?.hadRestricted === true &&
    metrics.restrictedContributionsCount === 0 &&
    metrics.totalContributions < prevMeta.lastTotalContributions
  ) {
    console.log(
      `[safeguard] Skipping SVG overwrite in CI: token returned 0 restricted (private) contributions (total=${metrics.totalContributions} < cached=${prevMeta.lastTotalContributions}). Add a classic/fine-grained PAT as secret PROFILE_STATS_TOKEN to auto-refresh private counts daily.`
    );
    return;
  }

  await Promise.all([
    fs.writeFile(path.join(ASSETS_DIR, 'hero-dark.svg'), renderHeroSvg(metrics, 'dark'), 'utf8'),
    fs.writeFile(path.join(ASSETS_DIR, 'hero-light.svg'), renderHeroSvg(metrics, 'light'), 'utf8'),
    fs.writeFile(path.join(ASSETS_DIR, 'velocity-dark.svg'), renderVelocitySvg(metrics, 'dark'), 'utf8'),
    fs.writeFile(path.join(ASSETS_DIR, 'velocity-light.svg'), renderVelocitySvg(metrics, 'light'), 'utf8'),
    fs.writeFile(
      META_PATH,
      JSON.stringify(
        {
          username: USERNAME,
          lastTotalContributions: metrics.totalContributions,
          hadRestricted: metrics.restrictedContributionsCount > 0,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n',
      'utf8'
    ),
  ]);

  console.log('Generated assets/hero-{dark,light}.svg, assets/velocity-{dark,light}.svg, and assets/stats-meta.json');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
