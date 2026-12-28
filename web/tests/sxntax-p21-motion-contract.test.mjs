import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const root = new URL('../components/skins/sxntax/', import.meta.url);
const read=(file)=>fs.readFileSync(new URL(file,root),'utf8');
test('options hidden without removing translation or stored offset controls',()=>{
 const css=read('lyrics/LyricsPerspective.module.css'),view=read('lyrics/LyricsPerspective.tsx');
 assert.match(css,/#lyrics-plus-reload-button/);
 assert.match(view,/lyrics-offset:/);
 assert.match(view,/switchDisplayMode/);
});
test('renderer anchors karaoke to decoded audio and exposes recovery state',()=>{
 const view=read('lyrics/LyricsPerspective.tsx'),hook=read('lyrics/audibleLyricsClock.ts');
 assert.match(view,/audioElement= null|audioElement = null/);
 assert.match(view,/data-lyrics-clock-state=\{reportedAudibleMode\}/);
 assert.match(view,/audible\.current\.observe/);
 assert.match(hook,/mediaLag/);
 assert.match(hook,/stationPaused/);
});
