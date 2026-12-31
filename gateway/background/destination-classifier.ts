import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parse } from 'yaml';
import lodash from 'lodash';
import type { DestinationSummaries, DestinationSummaryCategory } from '../database';
import { DESTINATION_SUMMARY_STATUS } from '../shared';

const require = createRequire(import.meta.url);
// The full `natural` package index eagerly loads every NLP module (about 40 MB resident).
// Only the Bayes classifier is used, so load that module directly.
type BayesClassifierInstance = {
  addDocument(document: string, label: string): void;
  train(): void;
  getClassifications(document: string): { label: string; value: number }[];
};
const BayesClassifier =
  require('natural/lib/natural/classifiers/bayes_classifier') as new () => BayesClassifierInstance;

const otherCategory = 'other';

type CategoryConfig = { name: string; keywords: string[]; domains: string[] };
type ClassifierConfiguration = {
  categories: CategoryConfig[];
  ignoredLabels: string[];
  twoPartPublicSuffixes: string[];
};

async function loadConfiguration(): Promise<ClassifierConfiguration> {
  const configuration = parse(
    await readFile(new URL('./domain-categories.yaml', import.meta.url), 'utf8'),
  ) as Partial<ClassifierConfiguration> | null;
  if (
    !lodash.isArray(configuration?.categories) ||
    !lodash.isArray(configuration?.ignoredLabels) ||
    !lodash.isArray(configuration?.twoPartPublicSuffixes)
  ) {
    throw new Error('Invalid domain category configuration');
  }
  for (const category of configuration.categories) {
    if (!lodash.isString(category?.name) || !lodash.isArray(category.keywords) || !lodash.isArray(category.domains)) {
      throw new Error('Invalid domain category entry');
    }
  }
  return configuration as ClassifierConfiguration;
}

export async function createDestinationClassifier() {
  const { categories, ignoredLabels, twoPartPublicSuffixes } = await loadConfiguration();
  const ignoredLabelSet = new Set(ignoredLabels);
  const publicSuffixSet = new Set(twoPartPublicSuffixes);
  const categoryColorIndexes = new Map(
    lodash.map(categories, (category, index): [string, number] => [category.name, index]),
  );

  function exactCategory(domain: string): string | null {
    let best: { category: string; length: number } | null = null;
    for (const category of categories) {
      for (const suffix of category.domains) {
        if ((domain === suffix || domain.endsWith(`.${suffix}`)) && (!best || suffix.length > best.length)) {
          best = { category: category.name, length: suffix.length };
        }
      }
    }
    return best?.category ?? null;
  }

  function registrableDomain(domain: string): string {
    const labels = domain.split('.');
    if (labels.length >= 3) {
      const suffix = `${labels.at(-2)}.${labels.at(-1)}`;
      if (publicSuffixSet.has(suffix)) return `${labels.at(-3)}.${suffix}`;
    }
    if (labels.length >= 2) return `${labels.at(-2)}.${labels.at(-1)}`;
    return domain;
  }

  const classifier = new BayesClassifier();
  for (const category of categories) {
    for (const label of category.keywords) {
      classifier.addDocument(label, category.name);
    }
  }
  classifier.train();

  function classify(domain: string): { category: string; service: string } {
    const root = registrableDomain(domain);
    const exact = exactCategory(domain);
    if (exact) return { category: exact, service: root };

    const labels = lodash.filter(domain.split(/[^a-z0-9]+/), (label) => label && !ignoredLabelSet.has(label));
    const document = lodash.join(labels, ' ');
    const classifications = classifier.getClassifications(document);
    const top = classifications[0];
    const next = classifications[1];
    const confidence = top && next ? top.value - next.value : 0;
    if (!top || top.value < 0.01 || confidence < 0.01)
      return { category: otherCategory, service: registrableDomain(domain) };
    return { category: top.label, service: registrableDomain(domain) };
  }

  function summarize(groups: [string, { domain?: string }[]][], retentionHours: number): DestinationSummaries {
    const summaries: DestinationSummaries = {};
    for (const [subscriptionId, destinations] of groups) {
      const classifiedDomains = new Map<string, { category: string; service: string }>();
      for (const destination of destinations ?? []) {
        const domain = String(destination.domain ?? '').toLowerCase();
        if (domain) {
          const root = registrableDomain(domain);
          const classification = classify(domain);
          classifiedDomains.set(root, classification);
        }
      }

      const categoryCounts = new Map<string, number>();
      const services = new Map<string, number>();
      for (const { category, service } of classifiedDomains.values()) {
        categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
        services.set(service, (services.get(service) ?? 0) + 1);
      }

      const total = classifiedDomains.size;
      const rankedCategories: DestinationSummaryCategory[] = lodash.orderBy(
        lodash.map(Array.from(categoryCounts), ([name, count]: [string, number]) => ({
          name,
          count,
          percentage: total ? Math.round((count * 100) / total) : 0,
          colorIndex: name === otherCategory ? null : (categoryColorIndexes.get(name) ?? null),
        })),
        ['count', 'name'],
        ['desc', 'asc'],
      );

      const meaningful = lodash.filter(rankedCategories, (category) => category.name !== otherCategory);
      const topCategories = lodash.take(meaningful, 3);
      let sentence = 'No domains observed in the retained period.';
      if (total) {
        const names = topCategories.length ? topCategories : lodash.take(rankedCategories, 3);
        const categoryNames = lodash.map(names, (category) => category.name);
        const topServices = lodash.map(
          lodash.take(
            lodash.orderBy(Array.from(services), [(entry) => entry[1], (entry) => entry[0]], ['desc', 'asc']),
            3,
          ),
          ([service]) => service,
        );
        sentence = `Observed mostly ${lodash.join(categoryNames, ' and ')} domains`;
        if (topServices.length) sentence += `, including ${lodash.join(topServices, ', ')}`;
        sentence += '.';
      }

      summaries[subscriptionId] = {
        status: total ? DESTINATION_SUMMARY_STATUS.READY : DESTINATION_SUMMARY_STATUS.EMPTY,
        sentence,
        domainCount: total,
        retentionHours,
        categories: rankedCategories,
      };
    }
    return summaries;
  }

  return { summarize };
}
