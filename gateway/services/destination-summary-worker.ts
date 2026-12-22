import { parentPort } from 'node:worker_threads';
import natural from 'natural';

const training = [
  ['social media', ['facebook', 'instagram', 'cdninstagram', 'twitter', 'x', 'tiktok', 'snapchat', 'reddit', 'linkedin', 'pinterest']],
  ['video', ['googlevideo', 'gvt1', 'ytimg', 'ggpht', 'youtube', 'youtu', 'netflix', 'twitch', 'vimeo', 'hulu', 'disney', 'primevideo']],
  ['music and audio', ['spotify', 'soundcloud', 'bandcamp', 'applemusic', 'deezer', 'tidal', 'podcast', 'audible']],
  ['messaging', ['whatsapp', 'telegram', 'discord', 'messenger', 'signal']],
  ['email', ['gmail', 'outlook', 'hotmail', 'mail', 'proton', 'yahoo', 'icloud']],
  ['search', ['google', 'googleapis', 'bing', 'msn', 'duckduckgo', 'yandex', 'baidu', 'brave', 'baloot', 'rond']],
  ['advertising', ['mopub', 'doubleclick', 'googlesyndication', 'googleadservices', 'adservice', 'ads']],
  ['analytics and telemetry', ['analytics', 'telemetry', 'sentry', 'datadog', 'segment', 'mixpanel', 'amplitude', 'hotjar', 'clarity']],
  ['finance', ['bourse-trader', 'tradingview', 'binance', 'coinbase', 'paypal', 'stripe', 'wise', 'revolut', 'kraken', 'mellat', 'saman', 'sepehr', 'tejarat', 'snapp-pay', 'snapp']],
  ['software and development', ['github', 'gitlab', 'bitbucket', 'npm', 'docker', 'stackoverflow', 'jetbrains', 'visualstudio', 'microsoft', 'azure', 'azureedge', 'vscode']],
  ['cdn and infrastructure', ['cloudflare', 'cloudflareinsights', 'cloudfront', 'akamai', 'akamaihd', 'fastly', 'gstatic', 'amazonaws', 'akamai', 'edgecast', 'stackpath', 'dns']],
  ['cloud services', ['amazonaws', 'azure', 'azureedge', 'googleapis', 'gcp', 'digitalocean', 'linode', 'vultr', 'heroku', 'cloudfront', 'firebase']],
  ['shopping', ['amazon', 'amazonaws', 'ebay', 'aliexpress', 'alibaba', 'shopify', 'etsy', 'walmart', 'target', 'bestbuy', 'wayfair']],
  ['gaming', ['steampowered', 'steamcommunity', 'steamstatic', 'epicgames', 'roblox', 'riotgames', 'battle', 'blizzard', 'ea', 'ubisoft', 'nintendo', 'minecraft']],
  ['news', ['bbc', 'cnn', 'reuters', 'apnews', 'nytimes', 'guardian', 'irna', 'irib', 'varzesh3', 'isna', 'mehrnews', 'yjc', 'tabnak', 'hamshahri', 'washingtonpost', 'forbes', 'bloomberg']],
  ['iranian services', ['digikala', 'snapp', 'snappfood', 'tapsi', 'divar', 'torob', 'namava', 'filimo', 'aparat', 'robinhood', 'emtiyaz', 'sheypoor', 'gap']],
  ['maps and transport', ['maps', 'mapbox', 'openstreetmap', 'waze', 'uber', 'lyft', 'booking', 'airbnb', 'tripadvisor']],
  ['productivity', ['office', 'office365', 'sharepoint', 'onedrive', 'dropbox', 'box', 'notion', 'slack', 'zoom', 'teams', 'drive', 'docs', 'calendar']],
  ['education', ['coursera', 'udemy', 'edx', 'khanacademy', 'canvas', 'moodle', 'scholar', 'wikipedia']],
  ['sports', ['espn', 'nba', 'nhl', 'mlb', 'nfl', 'fifa', 'uefa', 'sofascore', 'flashscore']],
  ['weather', ['weather', 'weatherapi', 'weatherstack', 'accuweather', 'openweathermap']],
  ['security', ['letsencrypt', 'cloudflare', 'safebrowsing', 'virustotal', 'malwarebytes', '1password', 'lastpass', 'bitwarden']],
  ['operating system updates', ['update', 'updates', 'windowsupdate', 'apple', 'googleapis', 'gvt1', 'playstation', 'nintendo']],
];

const classifier = new natural.BayesClassifier();
for (const [category, labels] of training) {
  for (const label of labels) {
    classifier.addDocument(label, category);
  }
}
classifier.train();

const exactCategories = [
  ['social media', ['facebook.com', 'fbcdn.net', 'instagram.com', 'cdninstagram.com', 'twitter.com', 'x.com', 'tiktok.com', 'snapchat.com', 'reddit.com', 'linkedin.com', 'pinterest.com']],
  ['video', ['googlevideo.com', 'gvt1.com', 'ytimg.com', 'ggpht.com', 'youtube.com', 'youtu.be', 'netflix.com', 'twitch.tv', 'vimeo.com', 'hulu.com', 'disneyplus.com', 'primevideo.com']],
  ['music and audio', ['spotify.com', 'spotifycdn.com', 'scdn.co', 'soundcloud.com', 'sndcdn.com', 'bandcamp.com', 'music.apple.com', 'deezer.com', 'tidal.com', 'audible.com']],
  ['messaging', ['whatsapp.com', 'whatsapp.net', 'telegram.org', 'discord.com', 'discord.gg', 'messenger.com', 'signal.org']],
  ['email', ['gmail.com', 'outlook.com', 'hotmail.com', 'proton.me', 'protonmail.com', 'yahoo.com', 'icloud.com']],
  ['search', ['google.com', 'google.de', 'googleapis.com', 'bing.com', 'msn.com', 'duckduckgo.com', 'yandex.com', 'yandex.ru', 'baidu.com', 'search.brave.com']],
  ['advertising', ['mopub.com', 'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagmanager.com', 'googletagservices.com', 'ads.twitter.com']],
  ['analytics and telemetry', ['google-analytics.com', 'googletagmanager.com', 'sentry.io', 'datadoghq.com', 'segment.io', 'segment.com', 'mixpanel.com', 'amplitude.com', 'hotjar.com', 'clarity.ms']],
  ['finance', ['bourse-trader.ir', 'tradingview.com', 'binance.com', 'coinbase.com', 'paypal.com', 'stripe.com', 'wise.com', 'revolut.com', 'kraken.com', 'bankmellat.ir', 'bmi.ir', 'sep.ir']],
  ['software and development', ['github.com', 'githubusercontent.com', 'gitlab.com', 'bitbucket.org', 'npmjs.org', 'docker.com', 'stackoverflow.com', 'jetbrains.com', 'visualstudio.com', 'vscode.dev', 'microsoft.com', 'azure.com']],
  ['cdn and infrastructure', ['cloudflare.com', 'cloudflareinsights.com', 'cloudfront.net', 'akamai.net', 'akamaihd.net', 'fastly.net', 'gstatic.com', 'googleusercontent.com', 'edgecast.com', 'stackpathcdn.com']],
  ['cloud services', ['amazonaws.com', 'azure.com', 'azureedge.net', 'googleapis.com', 'digitalocean.com', 'linode.com', 'vultr.com', 'heroku.com', 'cloudfront.net', 'firebaseio.com', 'firebase.google.com']],
  ['shopping', ['amazon.com', 'amazonaws.com', 'ebay.com', 'aliexpress.com', 'alibaba.com', 'shopify.com', 'etsy.com', 'walmart.com', 'target.com', 'bestbuy.com', 'wayfair.com']],
  ['gaming', ['steampowered.com', 'steamcommunity.com', 'steamstatic.com', 'epicgames.com', 'roblox.com', 'riotgames.com', 'battle.net', 'blizzard.com', 'ea.com', 'ubisoft.com', 'nintendo.com', 'minecraft.net']],
  ['news', ['bbc.com', 'cnn.com', 'reuters.com', 'apnews.com', 'nytimes.com', 'theguardian.com', 'irna.ir', 'irib.ir', 'varzesh3.com', 'isna.ir', 'mehrnews.com', 'yjc.ir', 'tabnak.ir', 'hamshahrionline.ir', 'washingtonpost.com', 'forbes.com', 'bloomberg.com']],
  ['iranian services', ['digikala.com', 'snapp.ir', 'snappfood.ir', 'tapsi.ir', 'divar.ir', 'torob.com', 'namava.ir', 'filimo.com', 'aparat.com', 'emtiyaz.ir', 'sheypoor.com', 'gap.im']],
  ['maps and transport', ['googlemaps.com', 'maps.google.com', 'mapbox.com', 'openstreetmap.org', 'waze.com', 'uber.com', 'lyft.com', 'booking.com', 'airbnb.com', 'tripadvisor.com']],
  ['productivity', ['office.com', 'office365.com', 'sharepoint.com', 'onedrive.live.com', 'dropbox.com', 'box.com', 'notion.so', 'slack.com', 'zoom.us', 'teams.microsoft.com', 'drive.google.com', 'docs.google.com', 'calendar.google.com']],
  ['education', ['coursera.org', 'udemy.com', 'edx.org', 'khanacademy.org', 'canvaslms.com', 'moodle.org', 'scholar.google.com', 'wikipedia.org']],
  ['sports', ['espn.com', 'nba.com', 'nhl.com', 'mlb.com', 'nfl.com', 'fifa.com', 'uefa.com', 'sofascore.com', 'flashscore.com']],
  ['weather', ['weather.com', 'weatherapi.com', 'weatherstack.com', 'accuweather.com', 'openweathermap.org']],
  ['security', ['letsencrypt.org', 'cloudflare.com', 'safebrowsing.google.com', 'virustotal.com', 'malwarebytes.com', '1password.com', 'lastpass.com', 'bitwarden.com']],
  ['operating system updates', ['windowsupdate.microsoft.com', 'update.microsoft.com', 'itunes.apple.com', 'appldnld.apple.com', 'playstation.net', 'nintendo.net']],
];

const otherCategory = 'other';
const categoryColorIndexes = new Map(
  [...new Set([...training, ...exactCategories].map(([category]) => category))]
    .map((category, index) => [category, index]),
);

function exactCategory(domain) {
  for (const [category, suffixes] of exactCategories) {
    for (const suffix of suffixes) {
      if (domain === suffix || domain.endsWith(`.${suffix}`)) return category;
    }
  }
  return null;
}

function classify(domain) {
  const root = registrableDomain(domain);
  const exact = exactCategory(root) ?? exactCategory(domain);
  if (exact) return { category: exact, service: root };

  const labels = domain.split(/[^a-z0-9]+/).filter(label => label && ![
    'com', 'net', 'org', 'io', 'ir', 'co', 'de', 'uk', 'fr', 'jp', 'cn', 'au',
    'tech', 'tv', 'gg', 'live', 'me', 'so', 'site', 'app', 'dev', 'online',
  ].includes(label));
  const document = labels.join(' ');
  const classifications = classifier.getClassifications(document);
  const top = classifications[0];
  const next = classifications[1];
  const confidence = top && next ? top.value - next.value : 0;
  if (!top || top.value < 0.01 || confidence < 0.01) return { category: otherCategory, service: registrableDomain(domain) };
  return { category: top.label, service: registrableDomain(domain) };
}

function registrableDomain(domain) {
  const labels = domain.split('.');
  const twoPartPublicSuffixes = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
    'com.au', 'net.au', 'org.au',
    'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
    'com.br', 'com.cn', 'com.de', 'co.in', 'co.nz', 'co.za',
    'ac.ir', 'co.ir', 'gov.ir', 'id.ir', 'net.ir', 'org.ir', 'sch.ir',
  ]);
  if (labels.length >= 3) {
    const suffix = `${labels.at(-2)}.${labels.at(-1)}`;
    if (twoPartPublicSuffixes.has(suffix)) return `${labels.at(-3)}.${suffix}`;
  }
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
      colorIndex: name === otherCategory ? null : categoryColorIndexes.get(name),
    })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

    const meaningful = rankedCategories.filter(category => category.name !== otherCategory);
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
