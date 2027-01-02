// Imported directly: destination-classifier.ts loads `natural` at module load, so it stays out of
// the ./index.ts barrel to keep the classifier out of the main and SQLite threads.
import { createDestinationClassifier } from './destination-classifier.ts';

type SummarizeTask = { groups: [string, { domain?: string }[]][]; retentionHours: number };

const classifier = createDestinationClassifier();

export default async function summarize({ groups, retentionHours }: SummarizeTask) {
  return (await classifier).summarize(groups, retentionHours);
}
