import { randomUUID } from 'node:crypto'

/**
 * Royal TSX documents for the tests, built in memory. Everything in them is made up: hosts are
 * from the documentation ranges and `example.*`, and the password values are random.
 */

/** A document with the given objects; each object is a list of `Property=value` pairs after its type. */
export function doc(...objects: string[][]): string {
  const body = objects
    .map(([type, ...props]) => {
      const fields = props.map((p) => {
        const eq = p.indexOf('=')
        return `    <${p.slice(0, eq)}>${p.slice(eq + 1)}</${p.slice(0, eq)}>`
      })
      return `  <${type}>\n${fields.join('\n')}\n  </${type}>`
    })
    .join('\n')
  return `\uFEFF<?xml version="1.0" encoding="utf-8"?>\n<RTSZDocument>\n${body}\n</RTSZDocument>`
}

/** Stands in for an encrypted password; it must never show up in what is imported. */
export const FILLER_PASSWORD = randomUUID()

/** Position within the parent; the objects are listed in the order Royal shows them. */
let position = 0
const object = (type: string, id: string, parent: string, name: string, ...props: string[]): string[] => [
  type,
  `ID=${id}`,
  `Name=${name}`,
  `PositionNr=${(position += 2)}`,
  `ParentID=${parent}`,
  ...props
]
const folder = (id: string, parent: string, name: string, ...props: string[]): string[] => object('RoyalFolder', id, parent, name, ...props)
const terminal = (id: string, parent: string, name: string, ...props: string[]): string[] =>
  object('RoyalSSHConnection', id, parent, name, 'ConnectionType=ssh;SSH', ...props)

const DEPLOY = ['CredentialMode=3', 'CredentialId=deploy']
const DB_ADMIN = ['CredentialMode=3', 'CredentialId=dbadmin']

const objects = [
  object('RoyalTrash', 'trash', 'doc', 'Trashcan'),
  terminal('retired', 'trash', 'retired-host', 'URI=192.0.2.99', 'Port=22', ...DEPLOY),

  folder('connections', 'doc', 'Connections'),
  folder('production', 'connections', 'Production'),
  folder('web', 'production', 'Web'),
  terminal('web-01', 'web', 'web-01', 'URI=192.0.2.10', 'Port=2222', ...DEPLOY),
  terminal('web-02', 'web', 'web-02', 'URI=192.0.2.11', 'Port=22', ...DEPLOY),
  terminal('db-01', 'production', 'db-01', 'URI=db-01.example.com', 'Port=22', ...DB_ADMIN),
  object('RoyalRDSConnection', 'win-jump', 'production', 'win-jump', 'URI=198.51.100.20', 'RDPPort=3389', ...DB_ADMIN),

  folder('lab', 'connections', 'Lab'),
  terminal('lab-box', 'lab', 'lab-box', 'URI=lab-box.example.net', 'Port=2200', 'CredentialMode=2', 'CredentialUsername=ops', 'CredentialKeyMode=0', 'CredentialKeyFile=~/.ssh/lab_ed25519'),
  terminal('lab-by-name', 'lab', 'lab-by-name', 'URI=192.0.2.30', 'Port=22', 'CredentialMode=4', 'CredentialName=deploy key'),
  terminal('lab-typed-login', 'lab', 'lab-typed-login', 'URI=192.0.2.31', 'Port=22', 'CredentialMode=2', 'CredentialUsername=tester', `CredentialPassword=${FILLER_PASSWORD}`),
  object('RoyalVNCConnection', 'lab-console', 'lab', 'lab-console', 'URI=192.0.2.40', 'Port=5901', 'CredentialMode=0'),
  object('RoyalSSHConnection', 'old-switch', 'lab', 'old-switch', 'ConnectionType=telnet;Telnet', 'IsTelnetConnection=True', 'URI=192.0.2.50', 'Port=23'),
  object('RoyalWebConnection', 'wiki', 'lab', 'wiki', 'URI=https://wiki.example.com/start'),
  folder('inherited', 'lab', 'Inherited', 'CredentialMode=2', 'CredentialUsername=team', 'CredentialKeyMode=0', 'CredentialKeyFile=~/.ssh/team_rsa'),
  terminal('inherits', 'inherited', 'inherits', 'URI=192.0.2.60', 'Port=22', 'CredentialFromParent=True', 'CredentialMode=1'),

  terminal('no-login', 'connections', 'no-login', 'URI=bastion.example.org', 'Port=22'),
  terminal('template', 'connections', 'ssh template', 'IsConnectionTemplate=True', 'Port=22'),
  terminal('serial', 'connections', 'console cable', 'IsSerialPortConnection=True', 'PortName=/dev/tty.example'),

  folder('credentials', 'doc', 'Credentials'),
  object('RoyalCredential', 'deploy', 'credentials', 'deploy key', 'UserName=deploy', 'PrivateKeyMode=0', 'PrivateKeyPath=~/.ssh/id_deploy'),
  object('RoyalCredential', 'dbadmin', 'credentials', 'db admin', 'UserName=dbadmin', `Password=${FILLER_PASSWORD}`),
  folder('tasks', 'doc', 'Tasks'),
  object('RoyalCommandTask', 'ping', 'tasks', 'Ping', 'CommandMac=/sbin/ping')
]

const ROOT = ['RoyalDocument', 'ID=doc', 'Name=Example', 'DocumentType=Workspace', 'SaveOption=2']

/** Nested folders, every way a login is given, and one of each kind that is skipped. */
export const sampleDocument = Buffer.from(doc(ROOT, ...objects))
/** The same document with a document password, which shows as a hash on `RoyalDocument`. */
export const protectedDocument = Buffer.from(doc([...ROOT, `PasswordHash=${FILLER_PASSWORD}`], ...objects))
