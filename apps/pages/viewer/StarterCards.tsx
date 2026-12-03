import { useEffect, useState } from "react";
import { isStarter, starters, type StarterId } from "../shared/starter-pages.ts";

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
          <i>Invites</i>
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
  disabled,
}: {
  onChoose: (id: StarterId) => void;
  disabled?: boolean;
}) {
  const [ids, setIds] = useState<StarterId[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/starters", { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) {
          const value: unknown = await response.json();
          if (!controller.signal.aborted && Array.isArray(value)) setIds(value.filter(isStarter));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  if (!ids.length) return <p className="library-empty">Start a page and write together.</p>;
  return (
    <section className="starter-picker" aria-label="Starter Pages">
      <h2>Pick a starting point</h2>
      <p>Choose a template to create your own editable Page.</p>
      <div>
        {ids.map((id) => (
          <button
            type="button"
            className={"starter-card starter-" + id}
            key={id}
            disabled={disabled}
            onClick={() => onChoose(id)}
          >
            <Preview id={id} />
            <strong>{starters[id].title}</strong>
            <span>{starters[id].detail}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
