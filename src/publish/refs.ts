// How the reports print the external references they cite.

// 'https://github.com/npm/documentation/issues/1960' → 'npm/documentation#1960'
const shortIssue = (url: string): string => {
  const m = String(url).match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
  return m ? `${m[1]}#${m[2]}` : url;
};

const registryHost = (url: string): string => String(url).replace(/^\w+:\/\//, '').replace(/\/+$/, '');

export { shortIssue, registryHost };
