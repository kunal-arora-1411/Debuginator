const rows = [
  ["Node.js", "Django", "Express", "FastAPI", "NestJS", "Python", "Flask", "Celery"],
  ["MongoDB", "Docker", "Railway", "npm", "TypeScript", "Render", "GitHub", "PyPI"],
];

export function LogoRiver() {
  return (
    <section className="stack-strip" aria-label="Frameworks, languages and tools">
      <div className="river">
        {rows.map((row, index) => (
          <div className="river-track" key={index}>
            <div className={index ? "river-row reverse" : "river-row"}>
              {[0, 1, 2, 3].map((copy) =>
                row.map((name) => (
                  <span className="river-item" key={copy + name} aria-hidden={copy !== 0}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`/images/stack/${name.toLowerCase().replace(".", "dot")}.svg`} alt="" />
                    {name}
                  </span>
                )),
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
