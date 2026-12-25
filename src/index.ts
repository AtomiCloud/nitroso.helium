import 'reflect-metadata';
import { Cli } from './cli/cli.ts';
import pinoCaller from 'pino-caller';

import { RootConfig } from './config/root.config';
import { ConfigLoader } from './system/loader.ts';
import { OtelService } from './system/tracing.ts';
import { SearcherBuilder } from './domain/searcher/builder.ts';
import { SearchCore } from './domain/search_core.ts';
import { MobileSearchCore } from './domain/mobile_search_core.ts';
import { ZincDate } from './util/zinc_date.ts';
import { Get } from './lib/get.ts';
import { Watcher } from './lib/watcher.ts';
import { Streamer } from './lib/streamer.ts';
import { Authenticator } from './lib/authenticator.ts';
import { loadDescope, loadRedis, loadZinc } from './constructors.ts';
import { DescopeAuth } from './lib/auth.ts';
import type { Auth } from './lib/interfaces.ts';
import { DetailFactory } from './errors/error_utility.ts';
import { Utility } from './utility.ts';
import { Checker } from './lib/checker.ts';
import { Updater } from './lib/updater.ts';
import { Populator } from './lib/populator.ts';
import { Refunder } from './lib/refunder.ts';
import { Reverter } from './lib/reverter.ts';
import { ReleaseBoost } from './lib/release_boost.ts';
import { Rechecker } from './lib/rechecker.ts';
import { PollerLists } from './lib/poller_lists.ts';
import { buildPoller } from './lib/poller_factory.ts';

// start up that cannot use DI
const landscape = process.env.LANDSCAPE;
const paths = ['config/app/config.yaml'];
const delimiter = '__' as const;
const prefix = 'ATOMI_' as const;
if (landscape) paths.push(`config/app/${landscape}.config.yaml`);
const configLoader = new ConfigLoader(prefix, delimiter, paths, RootConfig);
const cfg = await configLoader.load();

const otel = new OtelService(cfg);
const baseLogger = await otel.start();
const logger = pinoCaller(baseLogger);

// Start DI
const caches = loadRedis(cfg);
const descope = loadDescope(cfg.auth.descope);
const auth: Auth = new DescopeAuth(descope, cfg.auth.descope);
const zincDate = new ZincDate();
const searchCore = new SearchCore(cfg.app.searcher, logger);
const mobileSearchCore = new MobileSearchCore(cfg.app.searcher, logger);
const searchBuilder = new SearcherBuilder(searchCore, mobileSearchCore);
const detailFactory = new DetailFactory(cfg.error, cfg.app);
const utility = new Utility(detailFactory);

const watcher = new Watcher(cfg.app.watcher, logger, caches.get('live')!, searchBuilder, zincDate);
const live = caches.get('live')!;
const poller = buildPoller(logger, live, zincDate, cfg.app.poller?.takeTurns ?? false);
const streamer = new Streamer(logger, searchBuilder, poller, zincDate);
const authenticator = new Authenticator(logger, mobileSearchCore);
const getter = new Get(searchBuilder);
const zinc = loadZinc(cfg.zinc, auth);
const checker = new Checker(zinc, utility, zincDate);
const populator = new Populator(cfg.app.populator, logger, searchBuilder);
const releaseBoost = new ReleaseBoost(
  caches.get('live')!,
  logger,
  cfg.app.populator.boostHours,
  cfg.app.populator.releases ?? [],
);
const pollerLists = new PollerLists(live, zincDate, logger, (cfg.app.populator.pollerlists ?? 0) * 1000);
const rechecker = new Rechecker(
  zinc,
  utility,
  zincDate,
  logger,
  populator,
  pollerLists,
  cfg.app.populator.recheck,
);
const updater = new Updater(zinc, utility, zincDate, checker, logger, populator, releaseBoost, rechecker);

const refunder = new Refunder(logger, zinc, utility);
const reverter = new Reverter(logger, zinc, utility);

const cli = new Cli(logger, cfg, zincDate, watcher, getter, updater, refunder, reverter, streamer, authenticator);

await cli.start();
