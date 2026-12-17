import { parentPort } from 'node:worker_threads';
import natural from 'natural';

const training = [
  ['social media', ['facebook', 'instagram', 'cdninstagram', 'twitter', 'x', 'tiktok', 'snapchat', 'reddit', 'linkedin', 'pinterest']],
  ['video', ['googlevideo', 'gvt1', 'ytimg', 'ggpht', 'youtube', 'youtu', 'netflix', 'twitch', 'vimeo']],
  ['messaging', ['whatsapp', 'telegram', 'discord', 'messenger', 'signal']],
  ['search', ['google', 'googleapis', 'bing', 'msn', 'duckduckgo']],
  ['advertising', ['mopub', 'doubleclick', 'googlesyndication', 'googleadservices', 'adservice', 'ads']],
  ['finance', ['bourse-trader', 'tradingview', 'binance', 'coinbase', 'paypal']],
  ['cdn and infrastructure', ['cloudflare', 'cloudflareinsights', 'cloudfront', 'akamai', 'akamaihd', 'fastly', 'gstatic']],
];

const classifier = new natural.BayesClassifier();
for (const [category, labels] of training) {
  for (const label of labels) {
    classifier.addDocument(label, category);
  }
}
classifier.train();

function classify(domain) {
  const labels = domain.split(/[^a-z0-9]+/).filter(label => label && !['com', 'net', 'org', 'io', 'ir', 'co', 'de', 'tech', 'tv', 'gg'].includes(label));
  const document = labels.join(' ');
  const classifications = classifier.getClassifications(document);
  const top = classifications[0];
  const next = classifications[1];
  const confidence = top && next ? top.value - next.value : 0;
  if (!top || top.value < 0.01 || confidence < 0.01) return { category: 'other', service: registrableDomain(domain) };
  return { category: top.label, service: registrableDomain(domain) };
}

function registrableDomain(domain) {
  const labels = domain.split('.');
  if (labels.length >= 2) return `${labels.at(-2)}.${labels.at(-1)}`;
  return domain;
}

parentPort.on('message', ({ id, groups, retentionHours }) => {
  const summaries = {};
  for (const [subscriptionId, destinations] of groups) {
    const classifiedDomains = new Map();
    for (const destination of destinations ?? []) {
      const domain = String(destination.domain ?? '').toLowerCase();
      if (!domain) continue;
      const root = registrableDomain(domain);
      const classification = classify(domain);
      classifiedDomains.set(root, classification);
    }

    const categories = new Map();
    const services = new Map();
    for (const { category, service } of classifiedDomains.values()) {
      categories.set(category, (categories.get(category) ?? 0) + 1);
      services.set(service, (services.get(service) ?? 0) + 1);
    }

    const total = classifiedDomains.size;
    const rankedCategories = [...categories].map(([name, count]) => ({
      name,
      count,
      percentage: total ? Math.round(count * 100 / total) : 0,
    })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

    const meaningful = rankedCategories.filter(category => category.name !== 'other');
    const topCategories = meaningful.slice(0, 3);
    let sentence = 'No domains observed in the retained period.';
    if (total) {
      const names = topCategories.length ? topCategories : rankedCategories.slice(0, 3);
      const categoryNames = names.map(category => category.name);
      const topServices = [...services]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .slice(0, 3)
        .map(([service]) => service);
      sentence = `Observed mostly ${categoryNames.join(' and ')} domains`;
      if (topServices.length) sentence += `, including ${topServices.join(', ')}`;
      sentence += `.`;
    }

    summaries[subscriptionId] = {
      status: total ? 'ready' : 'empty',
      sentence,
      domainCount: total,
      retentionHours,
      categories: rankedCategories,
    };
  }
  parentPort.postMessage({ id, summaries });
});
