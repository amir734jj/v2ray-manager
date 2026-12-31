import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parse } from 'yaml';

const require = createRequire(import.meta.url);
// The full `natural` package index eagerly loads every NLP module (about 40 MB resident).
// Only the Bayes classifier is used, so load that module directly.
const BayesClassifier = require('natural/lib/natural/classifiers/bayes_classifier');

const otherCategory = 'other';

async function loadConfiguration() {
  const configuration = parse(await readFile(new URL('./domain-categories.yaml', import.meta.url), 'utf8'));
  if (
    !Array.isArray(configuration?.categories) ||
    !Array.isArray(configuration.ignoredLabels) ||
    !Array.isArray(configuration.twoPartPublicSuffixes)
  ) {
    throw new Error('Invalid domain category configuration');
  }
  for (const category of configuration.categories) {
    if (typeof category?.name !== 'string' || !Array.isArray(category.keywords) || !Array.isArray(category.domains)) {
      throw new Error('Invalid domain category entry');
    }
  }
  return configuration;
}

export async function createDestinationClassifier() {
  const { categories, ignoredLabels, twoPartPublicSuffixes } = await loadConfiguration();
  const ignoredLabelSet = new Set(ignoredLabels);
  const publicSuffixSet = new Set(twoPartPublicSuffixes);
  const categoryColorIndexes = new Map(categories.map((category, index) => [category.name, index]));

  function exactCategory(domain) {
    for (const category of categories) {
      for (const suffix of category.domains) {
        if (domain === suffix || domain.endsWith(`.${suffix}`)) return category.name;
      }
    }
    return null;
  }

  function registrableDomain(domain) {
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

  function classify(domain) {
    const root = registrableDomain(domain);
    const exact = exactCategory(root) ?? exactCategory(domain);
    if (exact) return { category: exact, service: root };

    const labels = domain.split(/[^a-z0-9]+/).filter((label) => label && !ignoredLabelSet.has(label));
    const document = labels.join(' ');
    const classifications = classifier.getClassifications(document);
    const top = classifications[0];
    const next = classifications[1];
    const confidence = top && next ? top.value - next.value : 0;
    if (!top || top.value < 0.01 || confidence < 0.01)
      return { category: otherCategory, service: registrableDomain(domain) };
    return { category: top.label, service: registrableDomain(domain) };
  }

  function summarize(groups, retentionHours) {
    const summaries = {};
    for (const [subscriptionId, destinations] of groups) {
      const classifiedDomains = new Map();
      for (const destination of destinations ?? []) {
        const domain = String(destination.domain ?? '').toLowerCase();
        if (domain) {
          const root = registrableDomain(domain);
          const classification = classify(domain);
          classifiedDomains.set(root, classification);
        }
      }

      const categoryCounts = new Map();
      const services = new Map();
      for (const { category, service } of classifiedDomains.values()) {
        categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
        services.set(service, (services.get(service) ?? 0) + 1);
      }

      const total = classifiedDomains.size;
      const rankedCategories = [...categoryCounts]
        .map(([name, count]) => ({
          name,
          count,
          percentage: total ? Math.round((count * 100) / total) : 0,
          colorIndex: name === otherCategory ? null : categoryColorIndexes.get(name),
        }))
        .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

      const meaningful = rankedCategories.filter((category) => category.name !== otherCategory);
      const topCategories = meaningful.slice(0, 3);
      let sentence = 'No domains observed in the retained period.';
      if (total) {
        const names = topCategories.length ? topCategories : rankedCategories.slice(0, 3);
        const categoryNames = names.map((category) => category.name);
        const topServices = [...services]
          .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
          .slice(0, 3)
          .map(([service]) => service);
        sentence = `Observed mostly ${categoryNames.join(' and ')} domains`;
        if (topServices.length) sentence += `, including ${topServices.join(', ')}`;
        sentence += '.';
      }

      summaries[subscriptionId] = {
        status: total ? 'ready' : 'empty',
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
