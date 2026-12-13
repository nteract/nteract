import path from "node:path";
import { readResults, story } from "@/fixtures/editorial-figures/data.mjs";
import { Example } from "./editorial-figure";

const results = readResults(path.join(process.cwd(), "fixtures/editorial-figures/results.jsonl"));

type Result = { number: number; source: string };

/** Resolve the fixture at build time. Only the chart needs client state. */
export function EditorialFigures({ from, to }: { from: number; to: number }) {
  return (
    <div className="not-prose divide-y divide-border">
      {results.slice(from - 1, to).map((data: Result) => {
        const [, prompt, caption] = story[data.number - 1];
        const id = `figure-${data.number}`;
        return (
          <section key={id} id={id} className="scroll-mt-20 space-y-3 py-6">
            <p className="text-sm leading-relaxed">{prompt}</p>
            <Example d={data} />
            <p className="text-sm leading-relaxed text-muted-foreground">
              <a
                className="font-medium text-foreground underline underline-offset-4"
                href={data.source}
              >
                Figure {data.number}
              </a>{" "}
              {caption}
            </p>
          </section>
        );
      })}
    </div>
  );
}
