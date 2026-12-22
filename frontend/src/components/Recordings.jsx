// Sessions recorded in this browser tab. (From Nov 23 they are also uploaded to the backend
// and scored; for now they live here and can be downloaded.)
export default function Recordings({ items }) {
  return (
    <section className="card" aria-labelledby="recLabel">
      <div className="label" id="recLabel" style={{ marginBottom: 10 }}>Recordings</div>
      {!items.length && <p className="muted" style={{ margin: 0 }}>Press Record, play, then Stop. Each session saves the raw acoustic input and the electric output.</p>}
      <div className="recs">
        {items.map((r) => (
          <div className="rec" key={r.id}>
            <div className="rec-head">
              <strong>Session {r.id}</strong>
              <span className="muted">{r.mode} · {r.duration.toFixed(1)} s · {r.time}</span>
            </div>
            <div className="rec-pair">
              <div>
                <div className="label">Acoustic (raw)</div>
                <audio controls src={r.rawUrl} />
                <a className="dl" href={r.rawUrl} download={`session-${r.id}-raw.webm`}>Download</a>
              </div>
              <div>
                <div className="label">Electric</div>
                <audio controls src={r.electricUrl} />
                <a className="dl" href={r.electricUrl} download={`session-${r.id}-electric.webm`}>Download</a>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
