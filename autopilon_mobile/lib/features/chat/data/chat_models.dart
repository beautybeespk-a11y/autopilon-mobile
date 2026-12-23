class Conversation {
  final String id;
  final String title;
  final String? agentId;
  // Server-computed: the stored agent still exists and this user can use
  // it. False with a non-null agentId = an old chat whose agent is gone.
  final bool agentAvailable;
  Conversation({required this.id, required this.title, this.agentId, this.agentAvailable = false});
  factory Conversation.fromJson(Map<String, dynamic> json) => Conversation(
        id: json['id']?.toString() ?? '',
        title: json['title'] ?? 'Untitled',
        agentId: json['agentId']?.toString(),
        agentAvailable: json['agentAvailable'] == true,
      );
}

class ChatAgent {
  final String id;
  final String name;
  ChatAgent({required this.id, required this.name});
  factory ChatAgent.fromJson(Map<String, dynamic> json) => ChatAgent(
        id: json['id']?.toString() ?? '',
        name: json['name'] ?? '',
      );
}

class Confirmation {
  final String confirmationId;
  final String toolName;
  final String? resolution; // "approved" | "rejected" | null (pending)
  Confirmation({required this.confirmationId, required this.toolName, this.resolution});

  factory Confirmation.fromJson(Map<String, dynamic> json) => Confirmation(
        confirmationId: json['confirmationId']?.toString() ?? '',
        toolName: json['toolName'] ?? '',
        resolution: json['resolution'],
      );

  Confirmation copyWith({String? resolution}) => Confirmation(
        confirmationId: confirmationId,
        toolName: toolName,
        resolution: resolution ?? this.resolution,
      );
}

class ChatMessage {
  final String id;
  final String role; // "user" | "assistant"
  final String content;
  final List<dynamic>? trace;
  final Confirmation? confirmation;

  ChatMessage({
    required this.id,
    required this.role,
    required this.content,
    this.trace,
    this.confirmation,
  });

  factory ChatMessage.fromJson(Map<String, dynamic> json) {
    // Stored messages carry trace/confirmation inside `meta` (the web
    // client spreads meta over the message); accept top-level too.
    final meta = json['meta'] is Map ? Map<String, dynamic>.from(json['meta'] as Map) : null;
    final trace = json['trace'] ?? meta?['trace'];
    final confirmation = json['confirmation'] ?? meta?['confirmation'];
    return ChatMessage(
      id: json['id']?.toString() ?? '',
      role: json['role'] ?? 'assistant',
      content: json['content'] ?? '',
      trace: trace is List ? trace : null,
      confirmation: confirmation is Map
          ? Confirmation.fromJson(Map<String, dynamic>.from(confirmation))
          : null,
    );
  }

  ChatMessage copyWith({String? content, Confirmation? confirmation, bool clearConfirmation = false}) =>
      ChatMessage(
        id: id,
        role: role,
        content: content ?? this.content,
        trace: trace,
        confirmation: clearConfirmation ? null : (confirmation ?? this.confirmation),
      );
}

/// Result of POST /research/knowledge/upload — mirrors what Chat.jsx keeps
/// in its `attachment` state after a successful upload.
class UploadedAttachment {
  final String id;
  final String title;
  final String type; // "document" | "image"
  UploadedAttachment({required this.id, required this.title, required this.type});

  factory UploadedAttachment.fromJson(Map<String, dynamic> json) => UploadedAttachment(
        id: json['id']?.toString() ?? '',
        title: json['title'] ?? '',
        type: json['type'] ?? 'document',
      );

  bool get isImage => type == 'image';
}

/// Tools that mutate something real (campaigns, memory, saved research) —
/// mirrors META_ACTION_TOOLS / isDeleteAction in Chat.jsx, used only for
/// button labels ("Delete" vs "Approve", "Cancel" vs "Reject").
bool isDeleteAction(String toolName) => toolName == 'delete_memory' || toolName == 'delete_saved_research' || toolName == 'delete_file';

const metaActionTools = {'create_campaign', 'update_campaign', 'pause_campaign', 'resume_campaign'};
