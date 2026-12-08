import {reminderCommand} from '../../../lib/proactive/reminders.js';
import fs from 'node:fs';
const [text, when] = JSON.parse(fs.readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(reminderCommand(text,when)));
