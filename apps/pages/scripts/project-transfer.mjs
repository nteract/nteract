import { pathToFileURL } from "node:url";
import { main, TransferError } from "./project-transfer.ts";
export * from "./project-transfer.ts";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof TransferError ? error.message : error);
      if (error?.uncertain)
        console.error("The last request may have been applied. Rerun the same command to resume.");
      process.exitCode = 1;
    },
  );
}
