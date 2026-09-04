import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { FileService } from '@syndatis-agent/core/services';

const dbPath = path.resolve(FileService.getSynagentDir(), 'api_keys.sqlite');
const dbDir = path.dirname(dbPath);

// Ensure the database directory exists
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

async function initializeDatabase() {
  const db = await open({
    filename: dbPath,
    driver: sqlite3.Database
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      creation_date TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'active' 
    );
  `);

  return db;
}

function generateApiKey(): string {
  return crypto.randomBytes(32).toString('hex');
}

async function storeApiKey(db: any, key: string, description?: string) {
  const creationDate = new Date().toISOString();
  await db.run(
    'INSERT INTO api_keys (key, creation_date, description) VALUES (?, ?, ?)',
    [key, creationDate, description]
  );
}

async function main() {
  const description = process.argv[2]; // Get description from command-line argument

  try {
    const db = await initializeDatabase();
    const apiKey = generateApiKey();
    await storeApiKey(db, apiKey, description);

    console.log('Generated API Key:', apiKey);

    await db.close();
  } catch (error) {
    console.error('Error generating API key:', error);
    process.exit(1);
  }
}

main();