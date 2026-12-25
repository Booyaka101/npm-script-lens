"use strict";
// How the reports print the external references they cite.
Object.defineProperty(exports, "__esModule", { value: true });
exports.registryHost = exports.shortIssue = void 0;
// 'https://github.com/npm/documentation/issues/1960' → 'npm/documentation#1960'
const shortIssue = (url) => {
    const m = String(url).match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
    return m ? `${m[1]}#${m[2]}` : url;
};
exports.shortIssue = shortIssue;
const registryHost = (url) => String(url).replace(/^\w+:\/\//, '').replace(/\/+$/, '');
exports.registryHost = registryHost;
