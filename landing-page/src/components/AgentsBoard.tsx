import "./agents-board.css";

const tools = [
  { name: "Claude", icon: "claude", color: "#df6236", x: 220, y: 117 },
  { name: "Grok", icon: "grok", color: "#111", x: 330, y: 87 },
  { name: "Copilot", icon: "githubcopilot", color: "#111", x: 440, y: 117 },
  { name: "GitHub", icon: "github", color: "#111", x: 192, y: 184 },
  { name: "GitLab", icon: "gitlab", color: "#f45821", x: 269, y: 237 },
  { name: "Slack", icon: "slack", color: "#111", x: 391, y: 237 },
  { name: "Linear", icon: "linear", color: "#5d64dd", x: 468, y: 184 },
];

const backgroundTiles = [
  [48, 30], [189, 30], [471, 30], [612, 30],
  [118, 99], [542, 99], [48, 173], [612, 173],
  [118, 245], [542, 245], [189, 309], [330, 309], [471, 309],
];

function ToolMark({ icon, color }: (typeof tools)[number]) {
  if (icon === "grok") {
    return (
      <g fill="#111">
        <circle r="10" stroke="#111" strokeWidth="2.5" fill="none" />
        <path d="M-15 15 3 -6 15 -15 -3 6Z" stroke="white" strokeWidth="1.4" />
      </g>
    );
  }
  if (icon === "slack") {
    return ["#36c5f0", "#2eb67d", "#ecb22e", "#e01e5a"].map((fill, i) => (
      <g key={fill} fill={fill} transform={`rotate(${i * 90})`}>
        <rect x="-14" y="-7" width="13" height="6" rx="3" />
        <circle cx="-4" cy="-11" r="3" />
      </g>
    ));
  }
  return (
    <foreignObject x="-13" y="-13" width="26" height="26">
      <div style={{ height: "100%", background: color, mask: `url(/images/stack/${icon}.svg) center / contain no-repeat` }} />
    </foreignObject>
  );
}

function Tile({ blank = false }: { blank?: boolean }) {
  return (
    <g transform="scale(1 .56)">
      <g transform="rotate(45)">
        <rect x="-27" y="-27" width="54" height="54" rx="14" fill="currentColor" transform="translate(9 9)" />
        <rect x="-27" y="-27" width="54" height="54" rx="14" fill={blank ? "var(--surface)" : "white"} stroke="currentColor" strokeWidth="2" />
      </g>
    </g>
  );
}

export function AgentsBoard() {
  return (
    <svg className="agents-board" viewBox="0 0 660 342" preserveAspectRatio="xMidYMid slice"
      role="img" aria-label="Agent connections to Claude, Grok, Copilot, GitHub, GitLab, Slack and Linear">
      <defs>
        <pattern id="board-grid" width="70" height="40" patternUnits="userSpaceOnUse">
          <path d="M0 20 35 0 70 20 35 40Z" fill="none" stroke="var(--line-strong)" strokeWidth=".6" />
        </pattern>
        <radialGradient id="socket">
          <stop stopColor="#160923" />
          <stop offset=".82" stopColor="#34185f" />
          <stop offset="1" stopColor="#9664ff" />
        </radialGradient>
      </defs>
      <rect width="660" height="342" fill="url(#board-grid)" opacity=".34" />
      {backgroundTiles.map(([x, y]) => (
        <g key={`${x}-${y}`} transform={`translate(${x} ${y})`} color="var(--line-strong)" opacity=".5">
          <Tile blank />
        </g>
      ))}
      <g stroke="var(--ink)" strokeWidth="1.6" strokeLinejoin="round">
        <path fill="var(--c-pink)" d="M128 137C190 27 470 27 532 137Q535 143 527 144L391 162Q387 163 383 158C364 135 296 135 277 158Q273 163 269 162L133 144Q125 143 128 137Z" />
        <g fill="var(--c-yellow)">
          <path id="board-sector" d="M389 173Q389 170 396 169L531 153Q540 152 541 159C554 230 450 290 342 293Q334 293 334 287V210Q334 205 340 205Q389 199 389 173Z" />
        </g>
        <use href="#board-sector" fill="var(--c-green)" transform="translate(660 0) scale(-1 1)" />
      </g>
      <g className="board-labels">
        <text x="330" y="65">AGENTS</text>
        <text transform="translate(181 242) rotate(32)">SCM</text>
        <text transform="translate(479 244) rotate(-32)">PRODUCTIVITY</text>
      </g>
      {tools.map(({ name, x, y }, index) => (
        <path key={name} className="board-wire" d={`M330 172 Q${x} 172 ${x} ${y}`}
          style={{ animationDelay: `${index * .55}s` }} />
      ))}
      <g transform="translate(330 170)">
        <ellipse cy="6" rx="38" ry="21" fill="#18121d" />
        <ellipse rx="37" ry="21" fill="url(#socket)" stroke="#17111b" strokeWidth="3" />
        <g className="board-eye" stroke="#241226" strokeWidth="1.6">
          <path fill="#ff4bc1" d="M-29 2Q-19 -19 0 -35Q19 -19 29 2Q0 19 -29 2Z" />
          <path fill="white" d="M-20 3Q0 -28 20 3Q0 12 -20 3Z" />
          <circle cy="0" r="7" fill="#391c5d" />
          <circle cx="-2" cy="-2" r="2" stroke="none" fill="white" />
        </g>
        <text y="33" className="board-protocol">MCP</text>
      </g>
      {tools.map((tool, index) => (
        <g key={tool.name} transform={`translate(${tool.x} ${tool.y})`}>
          <g className="board-tile" style={{ animationDelay: `${index * 90}ms` }}>
            <Tile />
            <g transform="scale(1 .56)"><ToolMark {...tool} /></g>
            <text y="39">{tool.name}</text>
          </g>
        </g>
      ))}
    </svg>
  );
}
