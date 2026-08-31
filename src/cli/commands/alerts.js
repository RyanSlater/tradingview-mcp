import { register } from '../router.js';
import * as core from '../../core/alerts.js';

register('alert', {
  description: 'Alert tools (list, create, delete)',
  subcommands: new Map([
    ['list', {
      description: 'List active alerts',
      handler: () => core.list(),
    }],
    ['create', {
      description: 'Create a price alert (--price) or an indicator-condition alert (--indicator)',
      options: {
        price: { type: 'string', short: 'p', description: 'Price level (price alerts)' },
        condition: { type: 'string', short: 'c', description: 'Condition: crossing, greater_than, less_than' },
        indicator: { type: 'string', short: 'i', description: 'Study to alert on — selects it in the dialog SOURCE dropdown (must be on the active chart)' },
        'study-condition': { type: 'string', description: 'Which alertcondition to use when the script defines more than one' },
        trigger: { type: 'string', short: 't', description: 'Frequency: once (default, ONE-SHOT), once_per_bar, once_per_bar_close, once_per_minute, every_time' },
        message: { type: 'string', short: 'm', description: 'Alert message' },
      },
      // The pre-2026-08-31 CLI defaulted condition to 'crossing', so a CLI
      // caller could never request the dialog default and an indicator alert
      // would have arrived asking for a price operator. The default now applies
      // only to the price path, and only when no condition was given.
      handler: (opts) => core.create({
        price: opts.price != null ? Number(opts.price) : undefined,
        condition: opts.condition || (opts.indicator ? undefined : 'crossing'),
        indicator: opts.indicator,
        study_condition: opts['study-condition'],
        trigger: opts.trigger,
        message: opts.message,
      }),
    }],
    ['delete', {
      description: 'Delete alerts (--all, or --id 123 --id 456)',
      options: {
        all: { type: 'boolean', description: 'Delete all alerts' },
        id: { type: 'string', multiple: true, description: 'Alert id to delete (repeatable) — from `tv alert list`' },
      },
      // The CLI could only ever delete ALL alerts, while the core has always
      // supported deleting by id. Fixed alongside the alert work (2026-08-31).
      handler: (opts) => core.deleteAlerts({
        delete_all: opts.all,
        alert_ids: opts.id ? [].concat(opts.id).map(Number) : undefined,
      }),
    }],
  ]),
});
