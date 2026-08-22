export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  graphql_public: {
    Tables: {
      [_ in never]: never;
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      graphql: {
        Args: {
          extensions?: Json;
          operationName?: string;
          query?: string;
          variables?: Json;
        };
        Returns: Json;
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
  public: {
    Tables: {
      inbox_events: {
        Row: {
          attachment_url: string | null;
          created_at: string;
          destination_record_id: string | null;
          extracted_entities: Json | null;
          id: string;
          intent: string | null;
          raw_payload: string;
          redrive_count: number;
          retry_count: number | null;
          source_actor_id: string;
          source_actor_name: string | null;
          source_channel_id: string;
          source_media_ref: string | null;
          source_message_id: string;
          sync_error_log: string | null;
          sync_status: string | null;
          updated_at: string;
          urgency: string | null;
        };
        Insert: {
          attachment_url?: string | null;
          created_at?: string;
          destination_record_id?: string | null;
          extracted_entities?: Json | null;
          id?: string;
          intent?: string | null;
          raw_payload: string;
          redrive_count?: number;
          retry_count?: number | null;
          source_actor_id: string;
          source_actor_name?: string | null;
          source_channel_id: string;
          source_media_ref?: string | null;
          source_message_id: string;
          sync_error_log?: string | null;
          sync_status?: string | null;
          updated_at?: string;
          urgency?: string | null;
        };
        Update: {
          attachment_url?: string | null;
          created_at?: string;
          destination_record_id?: string | null;
          extracted_entities?: Json | null;
          id?: string;
          intent?: string | null;
          raw_payload?: string;
          redrive_count?: number;
          retry_count?: number | null;
          source_actor_id?: string;
          source_actor_name?: string | null;
          source_channel_id?: string;
          source_media_ref?: string | null;
          source_message_id?: string;
          sync_error_log?: string | null;
          sync_status?: string | null;
          updated_at?: string;
          urgency?: string | null;
        };
        Relationships: [];
      };
    };
    Views: {
      inbox_dead_letters: {
        Row: {
          created_at: string | null;
          id: string | null;
          redrive_count: number | null;
          retry_count: number | null;
          source_actor_name: string | null;
          source_channel_id: string | null;
          source_message_id: string | null;
          sync_error_log: string | null;
          updated_at: string | null;
        };
        Insert: {
          created_at?: string | null;
          id?: string | null;
          redrive_count?: number | null;
          retry_count?: number | null;
          source_actor_name?: string | null;
          source_channel_id?: string | null;
          source_message_id?: string | null;
          sync_error_log?: string | null;
          updated_at?: string | null;
        };
        Update: {
          created_at?: string | null;
          id?: string | null;
          redrive_count?: number | null;
          retry_count?: number | null;
          source_actor_name?: string | null;
          source_channel_id?: string | null;
          source_message_id?: string | null;
          sync_error_log?: string | null;
          updated_at?: string | null;
        };
        Relationships: [];
      };
      inbox_pipeline_health: {
        Row: {
          latest_activity: string | null;
          oldest_age_seconds: number | null;
          oldest_created_at: string | null;
          row_count: number | null;
          sync_status: string | null;
        };
        Relationships: [];
      };
      inbox_unsupported_summary: {
        Row: {
          first_seen: string | null;
          last_seen: string | null;
          reason: string | null;
          row_count: number | null;
        };
        Relationships: [];
      };
    };
    Functions: {
      claim_pending_events: {
        Args: { batch_size?: number };
        Returns: {
          attachment_url: string | null;
          created_at: string;
          destination_record_id: string | null;
          extracted_entities: Json | null;
          id: string;
          intent: string | null;
          raw_payload: string;
          redrive_count: number;
          retry_count: number | null;
          source_actor_id: string;
          source_actor_name: string | null;
          source_channel_id: string;
          source_media_ref: string | null;
          source_message_id: string;
          sync_error_log: string | null;
          sync_status: string | null;
          updated_at: string;
          urgency: string | null;
        }[];
        SetofOptions: {
          from: "*";
          to: "inbox_events";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      invoke_worker_webhook: { Args: never; Returns: undefined };
      redact_expired_payloads: {
        Args: { p_limit?: number; p_retention_days?: number };
        Returns: number;
      };
      redrive_dead_letters:
        | { Args: { p_ids: string[]; p_limit?: number }; Returns: number }
        | { Args: { p_limit?: number }; Returns: number };
      sweep_stale_events: {
        Args: { p_limit?: number; p_max_attempts?: number };
        Returns: {
          dead_lettered: number;
          requeued: number;
        }[];
      };
      worker_dispatch_config: {
        Args: never;
        Returns: {
          configured: boolean;
          secret_name: string;
        }[];
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema =
  DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof (
      & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
        "Tables"
      ]
      & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
        "Views"
      ]
    )
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? (
    & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Views"
    ]
  )[TableName] extends {
    Row: infer R;
  } ? R
  : never
  : DefaultSchemaTableNameOrOptions extends keyof (
    & DefaultSchema["Tables"]
    & DefaultSchema["Views"]
  ) ? (
      & DefaultSchema["Tables"]
      & DefaultSchema["Views"]
    )[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R;
    } ? R
    : never
  : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
    "Tables"
  ][TableName] extends {
    Insert: infer I;
  } ? I
  : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I;
    } ? I
    : never
  : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
    "Tables"
  ][TableName] extends {
    Update: infer U;
  } ? U
  : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U;
    } ? U
    : never
  : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]][
      "Enums"
    ]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][
    EnumName
  ]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[
      PublicCompositeTypeNameOrOptions["schema"]
    ]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]][
    "CompositeTypes"
  ][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never;

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const;
