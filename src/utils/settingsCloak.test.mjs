import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const settings = await readFile(new URL('./settings.ts', import.meta.url), 'utf8');
const tabPage = await readFile(new URL('../pages/[lang]/settings/tab.astro', import.meta.url), 'utf8');

test('saved tab cloaks persist and apply on the first visit only', () => {
	assert.match(settings, /setVal\(SettingsVals\.tab\.cloak, cloak\)/);
	assert.match(settings, /superfission-cloak-seen/);
	assert.match(settings, /cloak !== "default" && !localStorage\.getItem\("superfission-cloak-seen"\)/);
});

test('blank cloaks open on the first visit only and never carry the app name', () => {
	assert.match(settings, /superfission-blank-seen/);
	assert.match(settings, /win\.document\.title = ""/);
	assert.match(settings, /<title><\/title>/);
	assert.match(tabPage, /setVal\(SettingsVals\.tab\.ab, val\.value\)/);
});
