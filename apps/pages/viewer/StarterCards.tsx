import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { isStarter, starters, type StarterId } from "../shared/starter-pages.ts";
import "./starter-cards.css";

function Preview({ id }: { id: StarterId }) {
  return (
    <span className="starter-preview" aria-hidden="true">
      <strong>{starters[id].preview}</strong>
      {id === "focus" ? (
        <span>
          □ My decision
          <br />□ Agent prep
        </span>
      ) : id === "design" ? (
        <span className="starter-options">
          <i>
            <mark>Invites</mark>
          </i>
          <i>Signup</i>
        </span>
      ) : (
        <span className="starter-bars">
          <i />
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}

export default function StarterCards({
  onChoose,
  fallback,
  disabled,
}: {
  fallback: ReactNode;
  onChoose: (id: StarterId) => Promise<void>;
  disabled?: boolean;
}) {
  const [ids, setIds] = useState<StarterId[] | null>(null);
  const [active, setActive] = useState<StarterId | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/starters", { signal: controller.signal })
      .then(async (response) => {
        const value: unknown = response.ok ? await response.json() : [];
        if (!controller.signal.aborted) setIds(Array.isArray(value) ? value.filter(isStarter) : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setIds([]);
      });
    return () => controller.abort();
  }, []);
  if (ids === null) return null;
  if (!ids.length) return fallback;
  async function choose(id: StarterId) {
    setActive(id);
    try {
      await onChoose(id);
    } finally {
      setActive(null);
    }
  }
  return (
    <section className="starter-picker" aria-label="Starter Pages">
      <h2>Get started</h2>
      <p>
        Pick a template to see what you and your agents can make together. Or just{" "}
        <a href="/connect">connect your agent</a> and start using Pages right away.
      </p>
      <div>
        {ids.map((id) => (
          <button
            type="button"
            className={"starter-card starter-" + id}
            key={id}
            disabled={disabled || active !== null}
            aria-busy={active === id}
            onClick={() => void choose(id)}
          >
            <Preview id={id} />
            <strong>{starters[id].title}</strong>
            <span role={active === id ? "status" : undefined}>
              {active === id ? "Creating Page…" : starters[id].detail}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
