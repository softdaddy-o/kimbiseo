import { createDatabaseStorage } from '@kimbiseo/sdk/testing';
import { ITEMS, twoTogether } from './answer-once-cases.js';

// The order of two requests is forced on the database of the live server too (#2308): one item for each way an answer is written (each test starts a database).
twoTogether(createDatabaseStorage, ITEMS.filter(([name]) => ['an option', 'a notice', 'a question of a specification', 'an option of a decision'].includes(name)));
