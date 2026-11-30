package org.sakethmetta.cutlog

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

/** Last good answer for each GET path, so every screen opens instantly and works offline. */
@Entity(tableName = "cache")
data class CacheRow(@PrimaryKey val key: String, val json: String, val at: Long)

/** Writes made while offline, sent in order when the network is back. */
@Entity(tableName = "outbox")
data class OutRow(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val method: String,
    val path: String,
    val body: String?,
    val label: String,
    val created: Long,
)

@Dao
interface StoreDao {
    @Query("SELECT * FROM cache WHERE `key` = :k")
    suspend fun get(k: String): CacheRow?

    @Upsert
    suspend fun put(r: CacheRow)

    @Query("SELECT * FROM outbox ORDER BY id")
    suspend fun outbox(): List<OutRow>

    @Query("SELECT COUNT(*) FROM outbox")
    fun pending(): Flow<Int>

    @Insert
    suspend fun add(r: OutRow): Long

    @Query("DELETE FROM outbox WHERE id = :id")
    suspend fun drop(id: Long)
}

@Database(entities = [CacheRow::class, OutRow::class], version = 1, exportSchema = false)
abstract class StoreDb : RoomDatabase() {
    abstract fun dao(): StoreDao

    companion object {
        @Volatile private var inst: StoreDb? = null
        fun get(ctx: Context): StoreDb = inst ?: synchronized(this) {
            inst ?: Room.databaseBuilder(ctx.applicationContext, StoreDb::class.java, "system-cache.db")
                .fallbackToDestructiveMigration(true)
                .build().also { inst = it }
        }
    }
}
