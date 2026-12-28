// Command migrate applies database migrations owned by auth and history.
package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/golang-migrate/migrate/v4"
	migratedb "github.com/golang-migrate/migrate/v4/database"
	"github.com/golang-migrate/migrate/v4/database/postgres"
	"github.com/golang-migrate/migrate/v4/source"
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/joho/godotenv"
	"github.com/lib/pq"
)

const (
	directionUp      = "up"
	directionDown    = "down"
	directionVersion = "version"
)

var services = []string{"auth", "history"}

func main() {
	if err := godotenv.Load(); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintln(os.Stderr, "could not load .env")
		os.Exit(1)
	}

	service := flag.String("service", "", "service migrations: auth, history or all (required for down)")
	direction := flag.String("direction", directionUp, "migration direction: up, down or version")
	steps := flag.Int("steps", 1, "number of migration steps for direction=down")
	flag.Parse()

	if err := run(*service, *direction, *steps); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(service, direction string, steps int) error {
	if service == "" {
		if direction == directionDown {
			return errors.New("down requires explicit service: auth, history or all")
		}
		service = "all"
	}
	targets, err := selectedServices(service)
	if err != nil {
		return err
	}
	if direction != directionUp && direction != directionDown && direction != directionVersion {
		return fmt.Errorf("unknown migration direction %q", direction)
	}
	if direction == directionDown && steps < 1 {
		return fmt.Errorf("steps must be greater than zero")
	}

	config, err := databaseConfigFromEnv()
	if err != nil {
		return err
	}
	// Check every target before all starts deleting data. Each actual down also
	// repeats the check under the same advisory lock used to execute its steps.
	if direction == directionDown {
		for _, target := range targets {
			if err := migrateService(target, "check-down", steps, config); err != nil {
				return err
			}
		}
	}
	for _, target := range targets {
		if err := migrateService(target, direction, steps, config); err != nil {
			return err
		}
	}
	return nil
}

func selectedServices(service string) ([]string, error) {
	if service == "all" {
		return services, nil
	}
	for _, candidate := range services {
		if service == candidate {
			return []string{service}, nil
		}
	}
	return nil, fmt.Errorf("unknown service %q: use auth, history or all", service)
}

type databaseConfig struct {
	host     string
	port     string
	name     string
	user     string
	password string
	sslMode  string
}

func databaseConfigFromEnv() (databaseConfig, error) {
	config := databaseConfig{
		host:     envOrDefault("POSTGRES_HOST", "127.0.0.1"),
		port:     envOrDefault("POSTGRES_PORT", "15432"),
		name:     envOrDefault("POSTGRES_DB", "messenger"),
		user:     envOrDefault("POSTGRES_USER", "messenger"),
		password: os.Getenv("POSTGRES_PASSWORD"),
		sslMode:  envOrDefault("POSTGRES_SSLMODE", "disable"),
	}
	if err := config.validate(); err != nil {
		return databaseConfig{}, err
	}
	return config, nil
}

// Validate without quoting values: connection parameters may themselves contain
// credentials. In particular, lib/pq URL errors can include the complete DSN.
func (c databaseConfig) validate() error {
	if c.password == "" {
		return errors.New("POSTGRES_PASSWORD must be set")
	}
	port, err := strconv.ParseUint(c.port, 10, 16)
	if err != nil || port == 0 || strings.IndexFunc(c.port, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return errors.New("POSTGRES_PORT must be an integer in 1..65535")
	}
	if strings.Contains(c.host, ":") {
		if _, err := netip.ParseAddr(c.host); err != nil {
			return errors.New("POSTGRES_HOST must be a hostname or unbracketed IP address")
		}
	} else if c.host == "" || strings.IndexFunc(c.host, func(r rune) bool {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			return false
		default:
			return true
		}
	}) >= 0 {
		return errors.New("POSTGRES_HOST must be a hostname or unbracketed IP address")
	}
	switch c.sslMode {
	case "disable", "require", "verify-ca", "verify-full":
	default:
		return errors.New("POSTGRES_SSLMODE must be disable, require, verify-ca or verify-full")
	}
	return nil
}

func envOrDefault(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func (c databaseConfig) url() string {
	databaseURL := &url.URL{
		Scheme: "postgres",
		Host:   net.JoinHostPort(c.host, c.port),
		Path:   "/" + c.name,
		User:   url.UserPassword(c.user, c.password),
	}
	query := databaseURL.Query()
	query.Set("sslmode", c.sslMode)
	databaseURL.RawQuery = query.Encode()
	return databaseURL.String()
}

func migrateService(service, direction string, steps int, config databaseConfig) (resultErr error) {
	if err := config.validate(); err != nil {
		return err
	}
	migrationsPath, err := filepath.Abs(filepath.Join("services", service, "migrations"))
	if err != nil {
		return fmt.Errorf("resolve %s migrations path: %w", service, err)
	}
	sourceDriver, err := iofs.New(os.DirFS(migrationsPath), ".")
	if err != nil {
		return fmt.Errorf("load %s migrations: %w", service, err)
	}
	defer func() { resultErr = errors.Join(resultErr, sourceDriver.Close()) }()

	connector, err := pq.NewConnector(config.url())
	if err != nil {
		// Never expose a URL parser error: it may embed the password-bearing DSN.
		return fmt.Errorf("invalid %s PostgreSQL connection parameters", service)
	}
	database := sql.OpenDB(connector)
	defer func() {
		resultErr = errors.Join(resultErr, database.Close())
	}()

	driver, err := postgres.WithInstance(database, &postgres.Config{
		SchemaName:      "public",
		MigrationsTable: service + "_schema_migrations",
	})
	if err != nil {
		return fmt.Errorf("create %s migration driver: %w", service, err)
	}

	migrationDriver := migratedb.Driver(driver)
	if direction == directionUp {
		migrationDriver = &checkedUpDriver{Driver: driver, service: service}
	}
	if direction == directionDown || direction == "check-down" {
		migrationDriver = &checkedDownDriver{Driver: driver, source: sourceDriver, steps: steps, database: database, service: service}
	}
	if direction == "check-down" {
		defer func() { resultErr = errors.Join(resultErr, driver.Close()) }()
		if err := migrationDriver.Lock(); err != nil {
			return fmt.Errorf("check %s rollback: %w", service, err)
		}
		return migrationDriver.Unlock()
	}
	migration, err := migrate.NewWithInstance("iofs", sourceDriver, service, migrationDriver)
	if err != nil {
		return errors.Join(fmt.Errorf("load %s migrations: %w", service, err), driver.Close())
	}
	defer func() {
		sourceErr, databaseErr := migration.Close()
		resultErr = errors.Join(resultErr, sourceErr, databaseErr)
	}()

	switch direction {
	case directionUp:
		err = migration.Up()
	case directionDown:
		err = migration.Steps(-steps)
	case directionVersion:
		version, dirty, versionErr := driver.Version()
		if versionErr == nil && version == migratedb.NilVersion && !dirty {
			fmt.Printf("%s: no migrations applied\n", service)
			return nil
		}
		if versionErr != nil {
			return fmt.Errorf("read %s migration version: %w", service, versionErr)
		}
		fmt.Printf("%s: version=%d dirty=%t\n", service, version, dirty)
		return nil
	}
	if errors.Is(err, migrate.ErrNoChange) {
		fmt.Printf("%s: no changes\n", service)
		return nil
	}
	if err != nil {
		return fmt.Errorf("apply %s migrations %s: %w", service, direction, err)
	}
	fmt.Printf("%s: %s complete\n", service, direction)
	return nil
}

// Preflight and execution share the PostgreSQL advisory lock. A concurrent
// migrator cannot change the version between counting steps and applying them.
type checkedDownDriver struct {
	migratedb.Driver
	source   source.Driver
	steps    int
	database *sql.DB
	service  string
}

func (d *checkedDownDriver) Lock() error {
	if err := d.Driver.Lock(); err != nil {
		return err
	}
	if err := d.check(); err != nil {
		return errors.Join(err, d.Unlock())
	}
	return nil
}

func (d *checkedDownDriver) check() error {
	version, dirty, err := d.Version()
	if err != nil {
		return err
	}
	if dirty {
		return migrate.ErrDirty{Version: version}
	}
	if d.steps < 1 {
		return errors.New("steps must be greater than zero")
	}
	for remaining := d.steps; remaining > 0; remaining-- {
		if version < 0 {
			return errors.New("not enough applied migrations for requested down steps")
		}
		if d.service == "history" && version == 6 {
			var exists bool
			if err := d.database.QueryRow("SELECT EXISTS (SELECT 1 FROM history.messages WHERE body = '')").Scan(&exists); err != nil {
				return fmt.Errorf("check messages without text before rollback: %w", err)
			}
			if exists {
				return errors.New("messages without text prevent rollback")
			}
		}
		if d.service == "auth" && version == 5 {
			if err := d.checkAuthPolicyDowngrade(); err != nil {
				return err
			}
		}
		if d.service == "auth" && version == 4 {
			if err := d.checkAuthContactDowngrade(); err != nil {
				return err
			}
		}
		if d.service == "history" && version == 5 {
			var exists bool
			if err := d.database.QueryRow("SELECT EXISTS (SELECT 1 FROM history.attachments)").Scan(&exists); err != nil {
				return fmt.Errorf("check attachment metadata before rollback: %w", err)
			}
			if exists {
				return errors.New("attachment metadata is not empty")
			}
		}
		if d.service == "history" && version == 9 {
			var exists bool
			if err := d.database.QueryRow(`SELECT EXISTS (SELECT FROM history.chats WHERE group_kind IS NOT NULL)
				OR EXISTS (SELECT FROM history.messages m WHERE NOT EXISTS (
					SELECT FROM history.chat_members c WHERE c.chat_id=m.chat_id AND c.user_id=m.sender_id
				))`).Scan(&exists); err != nil {
				return fmt.Errorf("check retained group authors before rollback: %w", err)
			}
			if exists {
				return errors.New("group data or retained authors prevent History v9 downgrade")
			}
		}
		if d.service == "history" && version == 10 {
			var exists bool
			if err := d.database.QueryRow(`SELECT EXISTS (SELECT FROM history.messages WHERE reply_to_message_id IS NOT NULL)`).Scan(&exists); err != nil {
				return fmt.Errorf("check saved replies before rollback: %w", err)
			}
			if exists {
				return errors.New("saved replies prevent History v10 downgrade")
			}
		}
		if d.service == "history" && version == 11 {
			var exists bool
			if err := d.database.QueryRow(`SELECT EXISTS (SELECT FROM history.group_invite_commands)`).Scan(&exists); err != nil {
				return fmt.Errorf("check accepted invitations before rollback: %w", err)
			}
			if exists {
				return errors.New("accepted group invitations prevent History v11 downgrade")
			}
		}
		if d.service == "history" && version == 12 {
			var exists bool
			if err := d.database.QueryRow(`SELECT EXISTS (SELECT FROM history.chats WHERE group_closed_at IS NOT NULL)`).Scan(&exists); err != nil {
				return fmt.Errorf("check closed groups before rollback: %w", err)
			}
			if exists {
				return errors.New("closed groups prevent History v12 downgrade")
			}
		}
		if d.service == "history" && version == 13 {
			var exists bool
			if err := d.database.QueryRow(`SELECT EXISTS (SELECT FROM history.message_mutation_events)
				OR EXISTS (SELECT FROM history.message_mutation_commands)`).Scan(&exists); err != nil {
				return fmt.Errorf("check saved message mutations before rollback: %w", err)
			}
			if exists {
				return errors.New("message mutations prevent History v13 downgrade")
			}
		}
		if d.service == "history" && version == 14 {
			var exists bool
			if err := d.database.QueryRow(`SELECT history.message_frame_enabled()
			  OR EXISTS (SELECT FROM history.message_frame_owners WHERE NOT retired)
			  OR EXISTS (SELECT FROM history.message_frame_lanes WHERE chat_id IS NOT NULL)
			  OR EXISTS (SELECT FROM history.message_mutation_events)
			  OR EXISTS (SELECT FROM history.message_mutation_commands)`).Scan(&exists); err != nil {
				return fmt.Errorf("check frame owners and mutations before rollback: %w", err)
			}
			if exists {
				return errors.New("active frame owners or recorded mutations prevent History v14 downgrade")
			}
		}
		if d.service == "history" && version == 15 {
			if err := d.checkHistoryEditDowngrade(); err != nil {
				return err
			}
		}
		if d.service == "history" && version == 16 {
			if err := d.checkGroupLinksDowngrade(); err != nil {
				return err
			}
		}
		body, _, err := d.source.ReadDown(uint(version))
		if err != nil {
			return fmt.Errorf("read rollback migration %d: %w", version, err)
		}
		if err := body.Close(); err != nil {
			return err
		}
		previous, err := d.source.Prev(uint(version))
		if errors.Is(err, os.ErrNotExist) {
			version = migratedb.NilVersion
		} else if err != nil {
			return err
		} else {
			version = int(previous)
		}
	}
	return nil
}

func (d *checkedDownDriver) checkHistoryEditDowngrade() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := d.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return fmt.Errorf("check History v15 downgrade: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `LOCK TABLE history.messages, history.message_edit_gate,
		history.message_original_send_fingerprints, history.message_mutation_events, history.message_mutation_commands
		IN ACCESS SHARE MODE NOWAIT`); err != nil {
		return fmt.Errorf("check History v15 downgrade locks: %w", err)
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT history.message_edit_enabled() IS DISTINCT FROM false
		OR EXISTS (SELECT FROM history.message_original_send_fingerprints)
		OR EXISTS (SELECT FROM history.message_mutation_events)
		OR EXISTS (SELECT FROM history.message_mutation_commands)`).Scan(&exists); err != nil {
		return fmt.Errorf("check saved message edits before rollback: %w", err)
	}
	if exists {
		return errors.New("enabled edit gate or recorded mutations prevent History v15 downgrade")
	}
	return tx.Commit()
}

// A plain SELECT in preflight can wait indefinitely behind a conflicting DDL
// lock, before the migration reaches its own bounded lock. Pin a read-only
// connection and refuse the conflict; the actual down locks and checks again.
func (d *checkedDownDriver) checkAuthContactDowngrade() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := d.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return fmt.Errorf("start Auth v4 rollback preflight: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `LOCK TABLE auth.contacts IN ACCESS SHARE MODE NOWAIT`); err != nil {
		return fmt.Errorf("lock contacts for Auth v4 rollback preflight: %w", err)
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT FROM auth.contacts WHERE origin <> 'manual')`).Scan(&exists); err != nil {
		return fmt.Errorf("check automatic contacts before rollback: %w", err)
	}
	if exists {
		return errors.New("automatic contacts prevent Auth v4 downgrade")
	}
	return nil
}

func (d *checkedDownDriver) checkAuthPolicyDowngrade() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := d.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return fmt.Errorf("start Auth v5 rollback preflight: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `LOCK TABLE auth.users, auth.contacts, auth.dm_policy_activation,
	        auth.contact_revisions IN ACCESS SHARE MODE NOWAIT`); err != nil {
		return fmt.Errorf("lock Auth v5 rollback preflight: %w", err)
	}
	var retained bool
	if err := tx.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT FROM auth.dm_policy_activation WHERE singleton AND NOT enabled)
	      OR EXISTS (SELECT FROM auth.users WHERE incoming_message_mode <> 'all')
	      OR EXISTS (SELECT FROM auth.contact_revisions)`).Scan(&retained); err != nil {
		return fmt.Errorf("check retained DM policy data before rollback: %w", err)
	}
	if retained {
		return errors.New("active or retained DM policy data prevents Auth v5 downgrade")
	}
	return nil
}

func (d *checkedDownDriver) checkGroupLinksDowngrade() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := d.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return fmt.Errorf("start History group link rollback preflight: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `LOCK TABLE history.group_links, history.group_join_commands IN ACCESS SHARE MODE NOWAIT`); err != nil {
		return fmt.Errorf("lock group link tables for rollback preflight: %w", err)
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT FROM history.group_links)
		OR EXISTS (SELECT FROM history.group_join_commands)`).Scan(&exists); err != nil {
		return fmt.Errorf("check persisted group links and join keys before rollback: %w", err)
	}
	if exists {
		return errors.New("issued group links or accepted join commands prevent schema downgrade")
	}
	return nil
}

// Known lock refusals occur before any DDL. golang-migrate already
// marked the target version dirty; restore the known previous clean version.
type checkedUpDriver struct {
	migratedb.Driver
	service string
}

func (d *checkedUpDriver) Run(body io.Reader) error {
	err := d.Driver.Run(body)
	code := migrationSQLState(err)
	if d.service == "auth" && code == "P0274" {
		return restoreVetoedVersion(d.Driver, err, 5, 4)
	}
	if d.service == "auth" && code == "P0271" {
		return restoreVetoedVersion(d.Driver, err, 4, 3)
	}
	if d.service != "history" {
		return err
	}
	switch code {
	case "P0252":
		return restoreVetoedVersion(d.Driver, err, 9, 8)
	case "P0254":
		return restoreVetoedVersion(d.Driver, err, 10, 9)
	case "P0257":
		return restoreVetoedVersion(d.Driver, err, 11, 10)
	case "P0260":
		return restoreVetoedVersion(d.Driver, err, 12, 11)
	case "P0263":
		return restoreVetoedVersion(d.Driver, err, 13, 12)
	case "P0268":
		return restoreVetoedVersion(d.Driver, err, 14, 13)
	case "P0271":
		return restoreVetoedVersion(d.Driver, err, 15, 14)
	case "P0280":
		return restoreVetoedVersion(d.Driver, err, 16, 15)
	}
	return err
}

// Run restores the previous clean version only for explicit, transactional
// rollback vetoes. A writer can commit after preflight but before the SQL
// obtains its table lock. The migrate advisory lock is still held here.
func (d *checkedDownDriver) Run(body io.Reader) error {
	err := d.Driver.Run(body)
	code := migrationSQLState(err)
	if d.service == "auth" && (code == "P0275" || code == "P0276") {
		return restoreVetoedVersion(d.Driver, err, 4, 5)
	}
	if d.service == "auth" && (code == "P0272" || code == "P0273") {
		return restoreVetoedVersion(d.Driver, err, 3, 4)
	}
	if d.service != "history" {
		return err
	}
	var vetoedVersion int
	switch code {
	case "P0248":
		vetoedVersion = 5
	case "P0250":
		vetoedVersion = 6
	case "P0251", "P0253":
		vetoedVersion = 9
	case "P0255", "P0256":
		vetoedVersion = 10
	case "P0258", "P0259":
		vetoedVersion = 11
	case "P0261", "P0262":
		vetoedVersion = 12
	case "P0264", "P0265":
		vetoedVersion = 13
	case "P0269", "P0270":
		vetoedVersion = 14
	case "P0272", "P0273":
		vetoedVersion = 15
	case "P0281", "P0282":
		vetoedVersion = 16
	default:
		return err
	}
	return restoreVetoedVersion(d.Driver, err, vetoedVersion-1, vetoedVersion)
}

func migrationSQLState(err error) pq.ErrorCode {
	var migrationErr migratedb.Error
	var pgErr *pq.Error
	if errors.As(err, &migrationErr) && errors.As(migrationErr.OrigErr, &pgErr) {
		return pgErr.Code
	}
	return ""
}

func restoreVetoedVersion(driver migratedb.Driver, err error, dirtyTarget, lastClean int) error {
	if rollbackErr := driver.Run(strings.NewReader("ROLLBACK")); rollbackErr != nil {
		return errors.Join(err, rollbackErr)
	}
	version, dirty, versionErr := driver.Version()
	if versionErr != nil {
		return errors.Join(err, versionErr)
	}
	if version == dirtyTarget && dirty {
		return errors.Join(err, driver.SetVersion(lastClean, false))
	}
	return err
}
