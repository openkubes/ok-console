import type { ConsoleDataPort, PlatformSnapshot } from '../domain/contracts'
import { platformFixture } from './fixtures'
import { resourceInventoryFixture } from '../addons/resourceExplorer/fixture'

const clone = <T,>(value: T): T => structuredClone(value)

export class FixtureConsoleAdapter implements ConsoleDataPort {
  async getSnapshot(): Promise<PlatformSnapshot> {
    return clone(platformFixture)
  }

  // Sample data for every kind, labelled as fixture data by the Resource Explorer.
  async getResourceInventory(clusterId: string) {
    return platformFixture.clusters.some(cluster => cluster.id === clusterId)
      ? { resources: resourceInventoryFixture(clusterId, platformFixture.generatedAt) } : {}
  }

  async getCluster(id: string) {
    return clone(platformFixture.clusters.find((cluster) => cluster.id === id))
  }

  async getEvidence(id: string) {
    return clone(platformFixture.evidence.find((evidence) => evidence.id === id))
  }
}

export const consoleData: ConsoleDataPort = new FixtureConsoleAdapter()
